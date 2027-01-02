# DESIGN.md — Front-end design decisions

> Companion to PLAN.md and SPECS.md. This document locks in the design decisions for the interface: visual direction, tokens, navigation, patterns for the key screens. Goal: that every screen built (by a human or by Claude Code) is consistent without re-litigating the choices.

## UX review fixes (2026-12)

`docs/redesign/UX-REVIEW-v2.1.md` listed what the product got wrong in use; the decisions it raised
are settled here: **type `stack/env`** to confirm (§5.2); **Discard/Cancel friction** on protected /
four-eyes envs and on others' runs, shortcuts `Shift+D` / `Shift+X` (§4.3, §5.7); a **mocked plan
with a real-input plan waiting behind it** is signalled (banners and links on both runs and in the
attention zone), never superseded automatically; **one label set** for variable-set selection and
worker routing, explained on the field and warned about when no online worker carries it; and the
rule **an error is never an empty state** — a query that failed says so with Retry; a cell that could
not load reads "Couldn't load", never "Never run"; the Plan tab of an unconfirmed run that cannot show
its plan says "Plan unavailable", and the confirmation repeats it.

## What changed in v2.1 (visual pass, 2026-12)

v2.1 is a readability pass inspired by Scalr's interface: same information, same state language and
colours, same behaviour, less visual noise. **The sections below describe v2.1 as shipped**; this table
only records what moved since v2. Before/after screenshots: `docs/redesign/screenshots/v2.1/`.

| § | v2 | v2.1 |
|---|---|---|
| 3.3 | UI 13 px; labels and data in mono, labels uppercase | UI 14 px; labels in sentence-case Sans; mono only for paths, URLs, code, identifiers and IDs |
| 3.2 | state badges are outlined boxes, uppercase | glyph + sentence-case word, no box; only *needs you* is a filled pill |
| 3.4 | bordered tables and panels, 4 px radius, 32 px controls | flat tables, `PageHeader` / `Section`, neutral `Pill`s, 6 px radius, 36 px controls (44 px < 768 px) |
| 2.2, 5.2 | tinted decision bar, many lines; the rail opens the logs | one headline, one context line, the rest under *Details*; the rail drives the right pane |
| 5.1 | tinted attention rows, mini rails in the cells | amber left edge, badge-only cells |

## What changed in v2 (front-end redesign, 2026-10)

v2 follows the stage-1 audit (`docs/redesign/AUDIT.md`, direction A "Blueprint, finished", validated).
Section numbers are kept so existing references (`DESIGN §5.2`, `§7`, `§8`…) still point to the same
subject. Changes versus v1:

| § | Change | Why (audit ref.) |
|---|---|---|
| 2.1 | **Achromatic chrome.** Brand violet is restricted to the logo, the focus ring and the selection mark; primary buttons and links are neutral. | Violet sat between running-blue and mocked-magenta and was the loudest colour on screen (C4). |
| 2.2 | Rail segments redefined (`Prepare · Plan · Check · Decision · Apply`) + an **outcome** cap; a failed run marks the failing segment; durations from log timestamps; mini variant spec'd. | The rail spun on finished runs and greyed out failed ones (C2). |
| 2.3 | **New: the environment summary rule** — an env is summarised by its active run, else its last *tracked* outcome, with drift/stale/lock/mock as modifiers. Never "the latest run". | The overview could show CANCELED while a prod decision was pending (C1). |
| 3.1 | Palette re-tuned for **AA on every background, both themes** (contrast table included); new `sunken`, `border-control`, `focus`, tint tokens. | 5 state colours failed AA in light, `queued` in both (C4). |
| 3.2 | **Two outcomes for `finished`** (APPLIED / NO CHANGES, + PLANNED, DESTROYED, EXECUTED); **"needs you" vs "waiting on someone"**; amber narrowed to the decision (drift, plan `~`, open threads become neutral). | Gap 4 and gap 3 of the brief; amber had five meanings (C4). |
| 3.3 | Type scale reduced (page titles 16 px); fonts **actually shipped** (self-hosted). | Fonts were never installed (C8). |
| 3.5–3.6 | **New:** diff tokens separate from state tokens; the full meaning → token → glyph → label map. | One hue, one meaning. |
| 4 | Navigation: Overview replaces Stacks as home; **space and names in the URL**; env page; Queue in the nav; responsive model (drawer < 1024 px, bottom bar < 768 px); keyboard map; ⌘K command list. | C5, C6. |
| 5.1 | Overview matrix fully specified: `EnvCell`, attention zone with *needs you* first, cascade preview on selection, URL filters, `j/k/h/l`. | Matrix was not built (C1, C6). |
| 5.2 | Run page rebuilt around the **decision bar**: reasons for every disabled action, four-eyes status, cascade preview, stale and mocked banners, Plan/Checks/Logs/Inputs/Discussion tabs, next-decision navigation. | C2. |
| 5.2 | **PlanDiff** parsed from the `tofu show` log section until the API serves the structured plan (AUDIT A1); destroys and replaces first and never collapsible; tag-only updates collapsed but counted; search. | Plan was three numbers (C2). |
| 5.3 | LogViewer spec'd for incremental fetch (`after_seq`), ordering by time, sections, first error. | C3. |
| 5.4 | Graph: edge labels = output names; magenta only when a mock was **consumed**; node drawer; run-group view deferred (AUDIT A5). | C1, C4. |
| 5.7 | Friction added to safety switches (four-eyes off, `protected` off, role/tier grants, force-unlock); no icon-only destructive control. | C7. |
| 5.8 | **New environment page** with run history. | Older runs were unreachable (C6). |
| 5.10 | New: variable sets, settings, login, notifications. | — |
| 8 | Folder structure, primitives, identity component contracts, lint/format tooling, story requirements. | C8. |
| 8 | UI text never cites the decision documents (no `§x.y`, `SPECS.md`, `AUDIT A5`): they are for the team. Enforced by lint. | A few helper texts pointed users to SPECS sections. |

What did **not** change in v2 (v2.1 later relaxed density and "data is mono"): dark-first, density, flat and ruled, "data is mono", the phase rail as
signature, amber = needs a human, magenta = mocked modifier, typed-name friction, destroys never
hidden, no browser storage, tokens only, WS invalidates queries (logs streamed).

This table is history: where v2.1 changed a rule again (page title size, radius, badges, mono), the
sections below are current.

**API work still open.** Every screen below is specified with a version that works on today's API,
marked **[today]**, and the exact version once the API exists, marked **[with Ax]**. The numbers come
from `docs/redesign/AUDIT.md` §6 (a snapshot, not maintained); this list is the current one:

| # | Still missing |
|---|---|
| A1 | the structured plan (`resource_changes`) on `GET /runs/{id}/plan` |
| A2 | the caller's effective rights on a run (their role in a space is `my_role` on `GET /spaces`) |
| A3 | who may still confirm, by name |
| A6 | `commits_ahead`: the field exists and the UI shows it, but nothing computes it |
| A7 | run events, for exact phase timings |
| A8 | display preferences (theme, shortcuts) on the profile |
| A9 | an audit journal non-admins can read, scoped to their spaces |
| A11 | queue entries with their worker name and the run holding the env |
| A12 | the dev personas' `allowed_tiers` |
| A13 | the stack and env names in a run notification |
| A14 | a paging cursor on the audit |

Delivered: A5 (`run_group_id`, `parent_run_id`, `triggered_run_ids` on a run) and A10 (log download),
both only partly used by the front (§5.3, §5.4).

---

## 1. Subject, audience, intent

- **Subject**: a control room for infrastructure. You come here to quickly answer three questions: *what is running?*, *what is waiting on a human decision — and is that human me?*, *who did what?*
- **Audience**: cloud/DevOps/SRE engineers. Expert, daily users, on the keyboard, often on a large screen, sometimes on call on whatever screen is at hand. Zero need for marketing seduction in the app.
- **Emotional intent**: **operational confidence**. The interface of a tool that applies destructive changes to production must be calm, dense, legible, unambiguous. No gamification, no decoration, no gratuitous animation.
- **The 3 a.m. test.** Every screen is judged by one scenario: an on-call engineer, woken up, on a laptop or a phone, must be able to tell in five seconds whether something waits on *them*, what it will change, and what happens if they click. Any element that can make them believe something false (a stale summary, an enabled button that will be refused, a hidden destroy) is a defect, not a polish item.
- **Anti-references**: the "generic SaaS dashboard" look (floating rounded cards, gradients, 3D illustrations) and the "hacker terminal" look (pure black + acid green). Both are defaults, not choices.

---

## 2. Visual direction

### 2.1 Concept: "operational blueprint", achromatic chrome

The aesthetic draws on **technical drawings and engineering schematics**: deep slate-blue backgrounds, fine strokes, short sentence-case labels, hierarchy carried by typography, whitespace and rules rather than by shadowed boxes.

- **Dark-first**: the dark theme is the reference theme (logs, on-call duty, the habits of the trade). The light theme is a full peer: same tokens, same contrast requirements, reachable from the UI (§8).
- **High density, but readable**: compact tables, tight line-height on data, generous margins around decision areas and between sections. Density is a service rendered to an expert, not a defect.
- **Flat and delimited by rules**: separations via whitespace, 1px borders and subtle background variations. No drop shadows, no glassmorphism. Radius 6 px (§3.4).
- **Achromatic chrome (v2).** Navigation, buttons, links, headings, tables and forms are drawn in the neutral scale only. **Every chromatic pixel on a screen means a state** (§3.2) or a diff (§3.5). The eye can then scan the matrix by colour in one second, and the label and glyph next to each colour carry the meaning for those who cannot see it.
  - Primary button: `text-primary` fill with `on-fill` text (the highest-contrast element of the chrome, without a hue).
  - Links: `text-primary`, underlined (1 px, offset 2 px); visited links are not distinguished. In tables and lists, `cell-link`: medium weight, underlined on hover and focus only.
  - Active nav item: `bg-raised` + `text-primary` + a 2 px `focus`-coloured bar on the left (the selection mark).
  - **Brand violet** survives in exactly three places: the logo's "D", the **focus ring**, and the **selection mark** (active nav, selected matrix cell, selected row). It never fills a button and never carries a state.

### 2.2 Signature element: the **phase rail**

THE memorable thing about the interface: a **vertical rail** on every run page that materializes the state machine (SPECS §4), and its **mini** horizontal variant in the environment's run history (§5.8).

**Segments** (in order):

| Segment | Covers run states | Shown when |
|---|---|---|
| `Prepare` | `queued` (as pending), `preparing` | always |
| `Plan` | `planning` | always |
| `Check` | `checking` | iff the plan ran `after_plan` hooks (SPECS §4.2), or the run is in `checking` now |
| `Decision` | `unconfirmed`, `confirmed` | always for `tracked`/`destroy`; shows **auto** when confirmed by the system (autodeploy), **not needed** when the plan was empty, absent for `proposed` runs |
| `Apply` | `applying` | `tracked`/`destroy`; **not needed** when the plan was empty |

`command` runs use `Prepare · Run`. The run's outcome (§3.2) is not on the rail: the `StateBadge` of the
action bar carries it ("Applied +3 ~1 −0", "No changes", "Failed at check"). An **outcome cap** after the
last segment is **[not built yet]**.

**Segment status** (each status = colour + glyph + text, never colour alone):

| Status | Glyph | Colour token | Meaning |
|---|---|---|---|
| pending | `○` | `state-queued` at full opacity, dashed stroke | not reached yet |
| active | `◐` | `state-running` + pulse | the run is in this phase now |
| waiting | `⏸` | `state-decision` | the run waits on a human here (only the Decision segment) |
| done | `●` (filled) | `state-finished` | completed |
| failed | `✕` | `state-failed` | the run failed **in this phase** |
| not needed | `–` | `text-secondary` | skipped by design (empty plan, no after_plan hooks shown as absent) |
| not run | `○` | `text-secondary`, struck | the run ended (discarded, canceled, failed) before this phase |

**Failed segment**: `Apply` if `confirmed_at` is set; otherwise the segment of the stage of the first
`fail` check (`before_init`/`after_init` → Prepare, `before_plan` → Plan, `after_plan` → Check);
otherwise `Plan` (a tofu failure before a plan exists), or `Prepare` when no worker ever claimed the
run (`command` runs: `Run` once claimed, else `Prepare`). A failure during Apply is labelled
**"Failed during apply — infrastructure may be partially changed"**: that sentence is the most
important thing on the page and is never truncated.

**Metadata** under each segment (Sans, `text-secondary`, diff counts in mono): duration computed from
the first and last log line timestamps of that phase **[today]**, exact from run events **[with A7]** —
on Plan, Apply and Run, and only once the phase ran; Plan: the summary `+a ~c −d`; Check: `2 ok · 1 warn`;
Decision: the confirmer's email (`… (rollout approval)` under a rollout, §5.11), `auto`, `discarded`,
`canceled` or `no changes`. How long a decision has been pending is in the run header's timeline
(§5.2); on the rail it is **[not built yet]**.

**Interaction**: the rail is the page's navigation (master–detail). Every segment is a button that shows
its own evidence in the right pane: Plan and Decision open the Plan tab, Check the Checks tab, Prepare,
Apply and Run the Logs tab at that phase's first line (`?tab=logs&line=applying.1`). The segment whose
evidence is on screen is selected (`bg-raised`, `aria-current`). Keyboard: segments are in the tab order
after the action bar. Below 1024 px the vertical rail is replaced by a **horizontal** variant (same
segments, labels under a coloured top rule) above the tabs.

**Mini variant** (run history rows): one 10 × 4 px cell per segment, 2 px gaps, same statuses (pending =
1 px outline, done = fill, failed = fill + a `✕` after the rail, waiting = amber fill). `role="img"` with
an `aria-label`: the one it is given, else each segment and its status in words. Matrix cells and graph
nodes do not use it: there the compact badge is the only encoding of the state.

**Motion**: the active segment pulses (opacity 1 → 0.45, 1.6 s) — the only ambient animation in the
app; `prefers-reduced-motion` replaces it with a static 0.7 opacity.

### 2.3 The truth of an environment (new in v2)

Wherever an environment is summarised — the overview matrix (`EnvCell`), the stack page, the graph
node, the ⌘K results — it is summarised by **one rule**, implemented once (`lib/envSummary.ts`) and
unit-tested:

1. **Primary run** = the environment's **active run** if any: the run holding the env (non-terminal,
   unique per env, SPECS §3.5), else a `queued` one — the uniqueness index excludes `queued`, so a run
   queued behind an unconfirmed plan must never hide that plan. Plan-only (`proposed`) runs are left
   out even while active: a drift check or a PR plan waiting for a worker must not hide a failure.
2. Otherwise, the **last terminal `tracked` or `destroy` run whose outcome is not DISCARDED or
   CANCELED**. `proposed` runs (PR plans), drift-check runs (`triggered_by=schedule`) and `command`
   runs **never** stand for the env once ended.
3. **Modifiers**, independent of the primary run, each with its own glyph (§3.6): drift
   (`drift_status`), stale (`stale`, `commits_ahead`), locked (`locked`), mocked (primary run
   `used_mocks`), fallback (primary run `used_secret_fallback`), PR (a pull-request plan is queued or
   running). An active drift check has no marker: it shows in the queue and in the env's run history.
4. **Deployed commit** = `commit_sha` of the last `finished` tracked run (applied or no changes),
   shown in the overview's selection panel, on the stack page and on the env page.

Consequence: an env whose last run was discarded still shows its last real outcome; an env with an
unconfirmed plan shows Unconfirmed even if newer runs were queued and canceled.

---

## 3. Design tokens

### 3.1 Palette

Tokens are CSS custom properties on `:root` / `[data-theme]` (§8). Contrast ratios are WCAG 2.x,
computed for each foreground on each background it is drawn on. Requirement: **≥ 4.5:1 for any
text** (the smallest is 12 px), **≥ 3:1 for non-text UI** (control borders, focus ring, rail strokes).
`border` is a decorative rule and is exempt; controls use `border-control`.

**Surfaces**

| Token | Dark | Light | Usage |
|---|---|---|---|
| `bg-base` | `#0C1118` | `#F6F8FA` | app background |
| `bg-surface` | `#141B24` | `#FFFFFF` | panels, tables, the matrix |
| `bg-raised` | `#1D2733` | `#EEF2F6` | hover, sticky headers, popovers, the selected rail segment, `Pill`, the docked actions on phones |
| `bg-sunken` | `#090D13` | `#EAEEF2` | log viewer, code blocks, plan attribute diffs |
| `border` | `#2A3542` | `#D3DAE2` | 1 px structural rules (decorative) |
| `border-control` | `#6B7A8B` | `#7D8A97` | input, select, checkbox and secondary-button borders |
| `overlay` | `rgba(0,0,0,.55)` | `rgba(27,39,51,.45)` | modal scrim only |

**Text and structure**

| Token | Dark | Light | Usage |
|---|---|---|---|
| `text-primary` | `#E8EEF4` | `#1B2733` | body, data, primary button fill |
| `text-secondary` | `#9AA6B2` | `#55626F` | labels, meta, eyebrows |
| `focus` | `#A28BFF` | `#6D3FD4` | focus ring, selection mark (brand violet) |
| `brand` | `#8B6CF0` | `#6D3FD4` | the logo only |
| `on-fill` | `#0C1118` | `#FFFFFF` | text and glyphs on a filled button or a solid badge (primary, decision, danger, mock) |

**States and modifiers** (semantics in §3.2)

| Token | Dark | Light |
|---|---|---|
| `state-queued` (neutral) | `#9AA6B2` | `#5C6875` |
| `state-running` | `#6EA8FF` | `#0B5CD5` |
| `state-decision` (= `state-unconfirmed`) | `#F0B445` | `#8A5300` |
| `state-finished` | `#4CC35E` | `#167032` |
| `state-failed` | `#FF7B72` | `#C4212C` |
| `mock` | `#F07CC0` | `#A3287F` |

**Tints** — a banner background that carries a state, always with the state's glyph and label:

| Token | Dark | Light | Usage |
|---|---|---|---|
| `decision-tint` | `#2A2213` | `#FFF3D6` | decision banners (fallback secret, a rollout awaiting approval or paused, an App not installed) |
| `failed-tint` | `#2A1517` | `#FFEBE9` | failed banner, failed-during-apply banner |
| `mock-tint` | `#2A1626` | `#FCEBF6` | mocked banner |

**Measured contrast** (min over the backgrounds listed):

| Foreground | Dark: base / surface / raised / sunken | Light: base / surface / raised / sunken |
|---|---|---|
| `text-primary` | 16.2 / 14.8 / 12.9 / 16.7 | 14.2 / 15.2 / 13.5 / 13.0 |
| `text-secondary` | 7.6 / 7.0 / 6.1 / 7.9 | 5.9 / 6.2 / 5.6 / 5.4 |
| `state-queued` | 7.6 / 7.0 / 6.1 / 7.9 | 5.3 / 5.7 / 5.1 / 4.9 |
| `state-running` | 7.9 / 7.2 / 6.3 / 8.1 | 5.6 / 6.0 / 5.3 / 5.1 |
| `state-decision` | 10.2 / 9.3 / 8.1 / 10.5 | 5.9 / 6.3 / 5.6 / 5.4 |
| `state-finished` | 8.4 / 7.7 / 6.7 / 8.6 | 5.8 / 6.2 / 5.5 / 5.3 |
| `state-failed` | 7.5 / 6.9 / 6.0 / 7.7 | 5.5 / 5.8 / 5.2 / 5.0 |
| `mock` | 7.5 / 6.9 / 6.0 / 7.7 | 6.2 / 6.6 / 5.9 / 5.7 |
| `focus` (non-text, ≥ 3) | 6.9 / 6.3 / 5.5 / 7.1 | 6.0 / 6.3 / 5.6 / 5.4 |
| `border-control` (non-text, ≥ 3) | 4.3 / 3.9 / 3.4 / 4.4 | 3.3 / 3.5 / 3.1 / 3.0 |

On tints, every state colour and both text colours stay ≥ 4.9:1 (dark ≥ 6.2, light ≥ 4.9 — the
lowest is `state-queued` on `failed-tint`, 4.96). `on-fill` on fills (dark / light): on `state-decision` 10.2 / 6.3; on `text-primary` 16.2 / 15.2;
on `state-failed` 7.5 / 5.8; on `mock` 7.5 / 6.6.

Trade-off, stated: AA forces the light amber down to `#8A5300`, which reads as ochre rather than
signal amber. It is still the only warm hue of the light theme, and the decision is always carried by
the `⏸` glyph and the "needs you" label as well.

**Disabled controls** do not use opacity. They use `text-secondary` on `bg-raised` with a dashed
`border-control`, keep ≥ 4.5:1, and always carry their reason (§5.2).

### 3.2 State language (identical semantics in both themes)

**Run states** — badge = glyph + label + colour. The label is a sentence-case Sans word, without a box; only the *needs you* form is a filled pill. The compact form (cells, lists) drops the counts and the "at …" part.

| State(s) | Badge label | Glyph | Token |
|---|---|---|---|
| `queued` | Queued | `○` | `state-queued` |
| `preparing` `planning` `checking` `confirmed` `applying` `running` | Preparing / Planning / Checking / Applying / Running (`confirmed` shows "Applying · starting"; `running` is a `command` run) | `◐` (pulse) | `state-running` |
| `unconfirmed` | Unconfirmed (the SPECS state name, kept for vocabulary consistency; the personal form below says what it means for the viewer) | `⏸` | `state-decision` |
| `failed` | Failed (+ "at `<segment>`"), or "Failed during apply" once an apply was decided (§2.2) or when it was stopped during apply | `✕` | `state-failed` |
| `discarded` | Discarded | `⊘` | `state-queued`, label struck through |
| `canceled` | Canceled | `⊘` | `state-queued`, label struck through |

**Outcomes of `finished`** (v2 — "succeeded" is never ambiguous):

| Outcome | Rule (today's data) | Label | Glyph | Token |
|---|---|---|---|---|
| Applied | `tracked`, `confirmed_at` set | Applied `+a ~c −d` | `✓` | `state-finished` |
| No changes | `tracked` or `destroy`, no `confirmed_at` (empty plan) | No changes | `=` | `state-finished` |
| Destroyed | `destroy`, `confirmed_at` set | Destroyed `+0 ~0 −d` | `✓` | `state-finished` |
| Planned | `proposed` | Planned `+a ~c −d` | `◇` | `state-finished` |
| Executed | `command` | Executed | `✓` | `state-finished` |

Applied and No changes share the green (both are successes) but never the glyph or the label, and
No changes carries no counts.

**The human signal, made personal** — amber means "a human decision is pending", and nothing else.
Two forms:

| Form | When | Rendering |
|---|---|---|
| **Needs you** | `unconfirmed` and the current user may **confirm** it (§5.2 rules; being able to discard is not enough) | a **solid** amber pill (`on-fill` text on `state-decision`): "Unconfirmed · needs you", "Needs you" when compact. Its attention row and action bar add a 3 px amber left edge, no fill |
| **Waiting on someone** | `unconfirmed` and the current user cannot confirm | the plain amber glyph and word ("⏸ Unconfirmed"), no box, with the reason in words beside it ("needs an approver with tier prod other than you") |

**Modifiers** overlay any state, are never colour-only, and stack in a fixed order after the badge:

| Modifier | Label / glyph | Token | Note |
|---|---|---|---|
| Mocked | `◆ Mocked` (compact `◆ Mock`) | `mock` | not real; blocks apply unless `allow_mock_apply` (SPECS §9.3) |
| Fallback | `◈ Fallback` | `state-decision` | a secret came from a fallback; blocks apply unless `allow_fallback_apply` (SPECS §15.5) — it demands a decision, hence amber |
| Stale | `↑3` (or `↑` until A6) | `text-secondary` | branch ahead of the deployed commit; attenuated (dotted underline) when `affects_project_root=false` (the commits ahead touch neither the project root nor the trigger paths, SPECS §3.1) |
| Drift | `≈ Drift` / `≈? Drift check failed` | `text-primary` | neutral per SPECS §19.5 — a fact to investigate, not a decision |
| Changed outside | `⇄ Changed outside` (compact `⇄ Outside`) | `text-primary` | unmanaged state written outside Stackd since its last observation (SPECS §19.7) — neutral, like drift |
| Locked | `⚿ Locked` | `text-primary` | the environment's own lock (§5.8) |
| PR | `PR` | `state-queued` | a pull-request plan is queued or running on the env (never a drift check) |

Absolute rule: these colours serve **only** state semantics. Never decorative blue, never green on a
button unrelated to a success, never amber for telemetry or log severity.

### 3.3 Typography

| Role | Font | Size / line-height | Usage |
|---|---|---|---|
| Display | IBM Plex Sans SemiBold, tracking −1 % | 24 / 32 | login, empty states only |
| Page title | IBM Plex Sans SemiBold | 20 / 28 | one per page (`PageHeader`) |
| Section | IBM Plex Sans SemiBold | 15 / 22 | panel and tab-section headings (`Section`) |
| UI body | IBM Plex Sans Regular | 14 / 22 | navigation, forms, prose, names, emails, statuses |
| Data | JetBrains Mono Regular, `tabular-nums` | 13 / 20 | paths, URLs, IDs, SHAs, addresses, keys, diff counts, code, logs |
| Eyebrow | IBM Plex Sans Medium, sentence case, `text-secondary` | 12 / 16 | column headers, field labels, group titles (`.eyebrow`) |
| Big number | JetBrains Mono Medium, `tabular-nums` | 20 / 28 | plan summary on the run page and the confirm popover |

**Mono is limited to paths, URLs, code, identifiers and IDs**: a `commit abc1234`, a `vpc-0f3a…`, a
`+3 ~1 −0`, a variable or output key, a `key=value` label, a log line are mono; names people chose
(stacks, environments, pools, tiers, spaces), emails, statuses, times and counts are Sans, with
`tabular-nums` where figures must align. Fonts are **self-hosted** (`@fontsource`), Latin subset, only
the weights in use imported (`main.tsx`): Sans 400, 500 (labels, `cell-link`, active items) and 600
(headings); Mono 400 and 500 (big numbers). `font-display: swap`. Preloading and fallback metric
overrides (against layout shift) are **[not built yet]**.

**Short ID**: an entity UUID is shown as its **last eight hex characters** (`run 9ce3880b`,
`shortId()` in `lib/ids.ts`), in mono. IDs are UUIDv7: the leading characters are a timestamp and only
change every ~65 s, so a prefix makes runs planned moments apart look identical. Commit SHAs keep their
first seven characters (git's convention).

### 3.4 Spacing, radius, elevation

- 4 px grid. Tables are flat: a quiet header row over one rule, no outer box, cell padding 10 × 12 px (row height ~42 px); attention rows 48 px min; forms: 16 px between fields, 32 px between groups, one column ≤ 768 px. Controls 36 px (44 px < 768 px).
- Page structure: `PageHeader` (title, one muted meta line, actions), then `Section`s (heading, ≤ 72 ch description, content) separated by whitespace; a bordered card only for a repeated editable item.
- Page gutters: 24 px ≥ 1024 px, 16 px below.
- Radius: 6 px everywhere; badges, the *needs you* pill and `Pill` fully rounded.
- Elevation: no shadows. Overlays (popover, dropdown, dialog, sheet) are `bg-raised` with a 1 px `border-control` border; modal dialogs add the `overlay` scrim.
- Iconography: Lucide, 16 px, stroke 1.5, always accompanied by a visible label when the action is destructive or state-changing. Pure icon buttons are allowed only for non-destructive tools (copy, refresh, collapse) and always have an `aria-label` and a tooltip.

### 3.5 Diff tokens (new in v2)

Plan diffs keep the convention every Terraform user knows, through **dedicated tokens** so a change to
a state colour never silently changes the diff (they alias the state values today):

| Token | Value | Glyph | Label in PlanDiff |
|---|---|---|---|
| `diff-create` | = `state-finished` | `+` | Create |
| `diff-destroy` | = `state-failed` | `−` | Destroy |
| `diff-replace` | = `state-failed` | `±` | Replace |
| `diff-update` | = `text-primary` | `~` | Update |
| `diff-read` | = `text-secondary` | `<=` / `→` / `·` | Read / Move / Other |

The update is **neutral** (v1 used amber): an in-place update is the least alarming action, and amber
is reserved to the decision. Zero counts are rendered in `text-secondary` without colour
(`+4 ~0 −0` colours only the `+4`).

### 3.6 Meaning map — one hue, one meaning

| Meaning | Colour | Glyph | Text always present |
|---|---|---|---|
| Something is executing | running blue | `◐` | Planning / Applying… |
| A human decision is pending | amber | `⏸` | Unconfirmed, + "needs you" or whom it waits for |
| A value is not the real secret (fallback) | amber | `◈` | Fallback |
| Success (applied, no changes, planned…) | green | `✓ = ◇` | outcome label |
| Failure | red | `✕` | Failed at … |
| Not real (mock) | magenta | `◆` | Mocked / Mock |
| Neutral, waiting for a machine | grey | `○` | Queued |
| Ended without effect | grey, struck | `⊘` | Discarded / Canceled |
| Focus, selection, brand | violet | ring / bar | — |
| Drift, changed outside, stale, lock, PR | no hue | `≈ ⇄ ↑ ⚿ PR` | Drift / Changed outside / ↑3 / Locked / PR |
| Diff create / destroy / replace / update | green / red / red / neutral | `+ − ± ~` | Create / Destroy / Replace / Update |
| Telemetry (HTTP status, log level, worker online) | neutral; red **only** for errors | — | the value itself |

---

## 4. Navigation architecture

```
┌──────────────┬───────────────────────────────────────────────────────────┐
│ StackD       │ demo / demo-network / prod / run 01a1276c   ● Live ⌘K bell │ ← top bar
│ ─────────    ├───────────────────────────────────────────────────────────┤
│ ▣ Overview 3 │                                                           │
│ ⎇ Graph      │                       content                             │
│ ⇧ Rollouts   │                                                           │
│ ≡ Queue   1  │        (max width 1440 px, tables and matrix full width)  │
│ ▥ Workers    │                                                           │
│ ▤ Audit      │                                                           │
│ ⚙ Var. sets  │                                                           │
│ ⚙ Settings   │                                                           │
│ ─────────    │                                                           │
│ space: demo ▾│                                                           │
│ alice · appr.│                                                           │
└──────────────┴───────────────────────────────────────────────────────────┘
```

- **Side nav (208 px, labels always visible — v1 decision kept)**: Overview (solid amber count badge = decisions that need *you*; `2?` with a tooltip when the space could not be refreshed: at least two), Graph, Rollouts (§5.11), Queue (neutral filled count badge = runs waiting > 2 min), Workers (`online/total`, red when none is online, "API down" when the API does not answer), Audit (admin only, §5.6), Variable sets, Settings. At the bottom: the **space switcher** (a Radix dropdown listing the space names, the current one marked; hidden when the user sees a single space) and the user block (email, role, allowed tiers) opening a menu with the theme toggle, keyboard shortcuts, single-key shortcuts on/off, Documentation and sign out. Active item: selection mark (§2.1).
- **Top bar**: entity breadcrumb, connection indicator (`● Live` / `◌ reconnecting…` / `✕ Offline`), ⌘K button ("Search ⌘K"), notification bell.
- **Breadcrumb**: built from entities, never from path segments: `space / stack / env / run 9ce3880b`. Each segment but the last is a link; the run segment is the current page (its URL is copied with ⌘K "Copy the link to this page"). Below 768 px only the **last two** segments are shown (`prod / run 9ce3880b`): the page header repeats the rest, and four truncated segments say nothing.
- **Responsive**: ≥ 1024 px as above. 768–1023 px: the side nav becomes a drawer (a sheet from the right) opened from a menu button in the top bar. < 768 px: a **bottom bar** with three destinations (Overview, Queue, Menu — the Menu opens the same drawer; notifications stay in the top bar at every width) and the run page's action bar docked above it.

### 4.1 URLs (v2)

| Route | Page |
|---|---|
| `/` | redirect to `/s/<space>` — the first space (by name) **that has stacks**, else the first space |
| `/s/:space` | Overview (matrix + attention zone) |
| `/s/:space/stacks/:stack` | Stack page |
| `/s/:space/stacks/:stack/envs/:env` | Environment page (§5.8) |
| `/runs/:runId` | Run page (space resolved from the run) |
| `/s/:space/graph` | Graph |
| `/s/:space/rollouts` | Rollouts list (§5.11) — the side nav's **Rollouts** entry (§4) |
| `/rollouts/:rolloutId` | Rollout page (§5.11; space resolved from the rollout, like the run page) |
| `/s/:space/bulk-plans` | The latest bulk plans (§5.13), reached from the dialog and from a report |
| `/bulk-plans/:bulkPlanId` | A bulk plan's report (§5.13; space resolved from it) |
| `/s/:space/variable-sets`, `/s/:space/variable-sets/:set` | Variable sets list and one set (§5.10) |
| `/s/:space/import` | Import from GitHub (§5.12) |
| `/github/callback`, `/github/installed` | where GitHub returns the browser (§5.12) |
| `/queue`, `/workers`, `/audit`, `/settings` | instance pages; the active space is in `?space=` when the user sees more than one |

Names are used instead of UUIDs where they are unique in their parent (space names; stack per space;
env per stack — SPECS constraints). A renamed entity breaks old name-based links, so **v1 routes
stay as redirects** (`/stacks/:uuid` → `/s/<space>/stacks/<name>`; `/stacks`, `/graph` and
`/variable-sets` → the current space's page), and the run URL stays UUID-based (it is the incident link).

**Everything that determines what is on screen is in the URL**: tab (`?tab=plan`), filters (`?q=app&state=attention&tier=prod`), the overview's selected cell and cascade preview (`?sel=demo-network/prod&cascade=1`), log position (`?tab=logs&line=planning.87`), plan search (`?plan_q=nat`), graph filter, view and node (`?env=prod&tier=prod&view=list&node=<id>`), env run-history filter (`?kind=`), stack settings section (`?tab=settings&sub=hooks`), instance settings section and space (`/settings?section=members&space=demo`). The active space is the URL's: `/s/:space`, or `?space=` on an instance page, written there on arrival whatever link led to it, so a reload or a shared link keeps it. (No browser storage, CLAUDE §4.8.)

**Tab title** (`app/DocumentTitle.tsx`): most specific name first, brand last, so pinned tabs stay
readable — `demo-network/prod · demo — StackD`, `Queue — StackD`. A run reads
`demo-network/staging · run 9ce3880b · unconfirmed — StackD` (the badge's word, lowercased, updated
live). When decisions need the viewer in the current space, their count leads: `(3) Overview · demo —
StackD`, so a background tab says a decision is waiting without a notification.

### 4.2 ⌘K command palette

Opened with ⌘K / Ctrl-K from anywhere (`cmdk` on a Radix dialog). Sections, in order **[today]**:

1. **Run** — for a full run UUID, open that run; for a short ID (8 hex characters or more), the matching run among those already loaded (the current runs of the spaces opened, and the runs of the pages visited), else a line asking to paste the whole run ID.
2. **Needs you** — the pending decisions the user can take, each opening its run.
3. **Go to** — the nav pages (Audit for admins only).
4. **Stacks** and **Environments** (`demo-network/prod`, with the tier and the compact badge of §2.3 when its runs are loaded, or "never run") across the user's spaces.
5. **Actions** — switch to light/dark theme, copy the link to this page, open the documentation.
6. **Spaces** — switch space (when the user sees more than one).

**[not built yet]**: actions on the current page (Plan this env, Plan with downstream, Confirm / Discard /
Cancel, Re-plan, copy commit SHA). When they are, each opens the same confirmation as the button it
mirrors: the palette never performs a state-changing action with less friction.

### 4.3 Keyboard map

| Key | Where | Action |
|---|---|---|
| `⌘K` / `Ctrl-K` | everywhere | palette |
| `g o` / `g q` / `g g` / `g a` | everywhere | go to Overview / Queue / Graph / Audit |
| `?` | everywhere | keyboard help |
| `/` | run page: the plan search on the Plan tab, the log search on the Logs tab (overview, queue and graph filters: **[not bound yet]**) | focus the filter / search |
| `j` `k` | matrix, attention zone | next / previous row (matrix: env of the same tier) |
| `h` `l` | matrix | the stack's env in the previous / next tier |
| `Home` `End` | matrix | the stack's first / last env |
| `Enter` | attention zone, matrix | open (matrix: the env page) |
| `r` / `s` | matrix | open the cell's run / toggle the downstream preview |
| `]` `[` | run page | next / previous run that needs you, on its Plan tab |
| `1`…`5` | run page | tabs Plan, Checks, Logs, Inputs, Discussion |
| `c` / `Shift+D` / `Shift+X` | run page | Confirm (opens its friction), Discard, Cancel — only when enabled, each opening the same friction as its button (a bare `d` / `x` acted in one keystroke: changed after the 2026-12 UX review) |
| `f`, `t`, `w`, `e` | log viewer | full screen, timestamps, wrap, jump to first error |
| `n` / `N` | log viewer | next / previous search match |
| `Esc` | overlays, full-screen logs, matrix | close, focus returns to the trigger; hide the downstream preview |

Single-letter shortcuts are inactive while focus is in a text field or an overlay is open, and can be
disabled from the user menu or Settings → Preferences (WCAG 2.1.4); the setting lives in memory.

---

## 5. Key screens — decisions

### 5.1 `/s/:space` — the overview (home)

The answer to "what is running, what waits on me, what is wrong" in one screen.

```
Overview  demo                                   [New environment from…]  [Import from GitHub]  [New stack]
filter [ app____ ]   state [ Needs attention ▾ ]   tier [ All ▾ ]   [Plan these 7 environments…]

┌ Attention  5 ──────────────────────────────────────────────────────────────────────────────────────────────┐
│ Needs you 1                                                                                                │
│ ▌(⏸ Needs you)  demo-network / staging  +1 ~1 −1   bob · 12m ago   you can confirm it        ↑ Stale plan  │
│ Waiting on someone 1                                                                                       │
│  ⏸ Unconfirmed  demo-network / prod     +4 ~0 −0   bob · 20m ago   needs an approver with tier prod…       │
│ Blocked 1                                                                                                  │
│  ⏸ Unconfirmed  demo-app / prod         +2 ~0 −0   bob · 20m ago   mocked inputs…                  ◆ Mock  │
│ Failed 1                                                                                                   │
│  ✕ Failed       demo-dns / dev                     bob · 6m ago    policy: require owner tag               │
│ Drift 1                                                                                                    │
│  ✓ Applied      demo-app / staging                 bob · 1h ago    drifted                                 │
└────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
 Stack            dev                    staging                prod  four-eyes
 ──────────────── ────────────────────── ────────────────────── ──────────────────────
 demo-app         ✓ Applied              ✓ Applied              ⏸ Unconfirmed
                  2h                     1h  ≈ Drift            20m  +2 ~0 −0  ◆ Mock
 demo-dns         ✕ Failed               (⏸ Needs you)          —
                  6m                     9m  +0 ~0 −3
 demo-network     ✓ Applied              (⏸ Needs you)          ⏸ Unconfirmed
                  3h  ↑                  12m  +1 ~1 −1  ↑       20m  +4 ~0 −0
```

**Attention zone** (pinned above the matrix, never auto-collapsed while it holds a *needs you* item):

- Groups, in order: **Needs you** (unconfirmed, the user can confirm), **Waiting on someone** (unconfirmed, the user cannot confirm — with the missing condition in words), **Blocked** (unconfirmed, and nobody can confirm: mocked or fallback with apply not allowed on the env), **Failed** (env's primary run failed, during apply or before), **Drift** (`drifted`, check error, or a state changed outside Stackd — SPECS §19.7). A row appears in the first matching group only. A stale plan (unconfirmed run whose commit ≠ env head) is a `↑ Stale plan` tag on its row — every unconfirmed run already falls in one of the first three groups.
- A group shows its first 5 rows, then "Show all n" / "Show fewer" (`?all=needs_you,failed`), so a long zone never pushes the matrix out of reach. Its label carries its full count. Decisions are sorted by longest wait, failures by most recent.
- Row: badge (compact) + `stack / env` + plan summary + who/age + the reason or next step + Enter target (the run page: Plan tab for decisions, Logs tab — opening at the first error — for failures; for drift, the drift run's Plan tab, else the env page). A *needs you* row has a 3 px amber left edge and no fill. The reason is never truncated: on a phone it wraps on its own line.
- A **Blocked** mocked plan with a real-input plan queued behind it (never a pull request's plan or a drift check) says so ("A plan with real inputs is waiting behind it — discard this one") and links "Open the waiting plan `<id>`".
- Empty zone: one line, "Nothing needs attention in demo." — not hidden, so its absence is never ambiguous.
- Between the header and the zone: one banner per rollout awaiting approval, paused or running (§5.11), and one per bulk plan under way (§5.13); when a refresh of the space failed, an error banner with **Retry** and the age of the state still shown. A space that never loaded shows the error alone, never "No stack".

**Matrix**:

- Rows = stacks of the space, by name (sorting by "worst state" or last activity is **[not built yet]**). Columns = the **tiers** present in the space, by `position`; the header shows the tier, plus `four-eyes` when it requires it. Never one column per env name: names differ from a repo's stack to the next (`prod`, `prod-ew1`, `prod-eu`), and a column each leaves the matrix nearly empty. A stack with several envs in a tier (one per region) takes as many lines, by env `position` then name, so an env is always one cell; a tier the stack has no env in shows `—`. The cell says the env's name unless every env of the column is named after its tier.
- Sticky header row and first column: the matrix scrolls both ways inside its own box (70 % of the viewport's height at most), never the page sideways. The selection details, right under the box, stay close to the selected cell.
- **`EnvCell`** (one per env, 180 px min): line 1 = the compact state badge; line 2 = the env's name when the column needs it, short age (`45s`, `12m`, `3h`, `4d`), the plan summary when unconfirmed, then the modifiers (§3.2). "Never run" when the env has no run to show; on the stack page, which reads each env's runs, "? Couldn't load" when they could not be read. The cell background never changes; the selected cell has a violet left edge (`ring`).
- **Selection details**: clicking or focusing a cell selects it (`?sel=stack/env`) and opens a panel under the matrix: `stack / env`, tier, branch, modifiers, deployed commit, branch head, active run or last outcome with who/age, "Confirm needs …" for a pending run, and the actions the user can take (Show downstream, Open run, Open environment, Plan — writer+, when no run is active). A hover popover on the cell is **[not built yet]**.
- **Cascade preview on demand**: `s` (or "Show downstream" in the selection panel; `?cascade=1`) outlines the selected cell's downstream cells (BFS over `GET /graph` edges) with a dashed selection mark and a `↳ will plan` / `↳ plans if outputs change` line, and the panel lists them ("demo-app/prod (if outputs change)"). `s` again or "Hide downstream" clears.
- **Filters** in a top bar, reflected in the URL: text (stack or env name), state (All, Needs attention, Needs you, Running, Failed, Drift, Branch ahead), tier. Above the attention zone, and applied to it too, env by env: its count then reads `2 of 7`, so a filter never hides a decision silently. In the matrix, filtering by state hides non-matching rows, not cells.
- **Keyboard**: the matrix is a `role="grid"` with roving tabindex (`h/j/k/l`, arrows, `Home`/`End`, Enter, `r`, `s`). Its one tab stop is the selected cell, else the first env; moves go to the next env in that direction, over the `—`; the filters, then the attention zone (a list), come before it in the tab order.
- **Data**: one request, `GET /spaces/{id}/overview` (SPECS §12): the stacks, the environments, and for each the runs §2.3 needs. The graph, the sidebar's count, ⌘K and the run page share it. One WebSocket subscribed to every `environment:<id>` channel: a run event re-reads the space, at most once every 2 s however many runs move; plus a 60 s poll. Skeleton blocks while loading. Pages that only name environments across spaces (Queue, notifications, ⌘K, Audit, variable sets, tiers) read `GET /environments`, never one list per stack.
- **Header actions** (writer+): **New environment from…** (§5.11, when the space has environments), **Import from GitHub** (§5.12, when it has stacks) and **New stack**; on phones the secondary ones fold into a "More" menu.
- **Empty states**: no stack → "No stack in demo yet.", with **Import from GitHub** as the primary action (writer+), "or create one by hand with New stack", a help link, and the user's other spaces as links. No match → "No stack matches these filters." and a button that clears them.
- **< 768 px**: the filters and the attention zone first, then one block per stack listing its envs as rows (`EnvCell` full width). No horizontal scroll.

### 5.2 `/runs/{id}` — the most important screen

```
┌ demo / demo-network / prod / run 01a1276c ────────────────────────────────────────── ● Live ─┐
│ demo-network / prod  run 01a1276c                                                            │
│ 2af0351 “widen subnet, drop NAT” · jdoe · branch main · triggered by bob@… · 20m ago         │
│ · queued 40s · planned in 14s · waiting 20m for a decision                                   │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│▌(⏸ Unconfirmed · needs you) Waiting for your decision.                       ← RunActionBar  │
│▌four-eyes: triggered by bob@… · you can confirm · can trigger demo-app/prod if network_name… │
│▌▸ Details                              [Cancel run] [Discard] [Confirm apply]   ‹ ›          │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ Plan computed on 2af0351. The branch head is now 125304e (ahead).         [Re-plan on head]  │
├────────────┬─────────────────────────────────────────────────────────────────────────────────┤
│ ● Prepare  │ [Plan +4 ~0 −1] [Checks 2 passed] [Logs] [Inputs] [Discussion 1 open]           │
│   6s       │                                                                                 │
│ ● Plan     │ +4 ~0 −1                    search [ nat_____ ]                                 │
│   14s      │ − Destroy 1 ─────────────────────────────────────────────── Always expanded     │
│▐⏸ Decision▌│   − terraform_data.nat_gateway                                                  │
│            │       − input = "nat-eu-west-1" -> null                                         │
│ ○ Apply    │ + Create 4   ▸ terraform_data.network  ▸ …subnet_private  ▸ …subnet_db  ▸ …     │
└────────────┴─────────────────────────────────────────────────────────────────────────────────┘
```

**Header** (identity, read-only):

- Title: `stack / env` (link to the env page) + run short ID, and a badge for a run that is not
  `tracked` ("PR plan", "Drift check", "Bulk plan", "− Destroy", "Command").
- One meta line: commit SHA (copy), commit message, author, branch; how it was triggered ("triggered by
  bob@…" or "by you", "via webhook", "via drift check", "via dependency → run X of network/prod", a link
  to the parent run); the rollout and level (§5.11); age (relative, absolute ISO on hover).
- The **timeline**, from the run's timestamps and log durations: "queued 2m · planned in 14s · waited
  2h 30m for a decision · applied in 48s"; live, its last step reads "planning for…", "waiting … for a
  decision" or "applying for…". A queued run says only how long ago it was queued.
- The command and its arguments for a `command` run; under the line, chips for the plan options
  (targeted or replaced addresses, §5.8).
- The worker is **[not shown yet]**.

**`RunActionBar`** — on `bg-base`, sticky under the top bar on desktop, with a 3 px amber left edge when
the run needs you:

1. **Headline**: `StateBadge` (with outcome) + modifiers, then one sentence that says what the run waits
   for or how it ended: "Waiting for your decision.", "Waiting for a decision — needs an approver with
   tier prod other than bob", "Queued — waiting for the environment", "Applied 2h ago — confirmed by
   alice", "No changes — nothing was applied.", "Discarded by bob — nothing was applied.", "Apply is
   blocked: this plan used placeholder values."
2. **One context line**, muted. Pending: four-eyes and who triggered (for a cascade run, the apply it
   comes from) · "you can confirm" · which envs the apply can trigger, "if its outputs change". Finished:
   the runs it triggered, as links. On a terminal run, a second line says what **Plan again** would plan.
3. **Details** (a disclosure): why four-eyes applies (tier `requires_four_eyes` — fail-closed when the
   tier is missing from the catalog —, `protected`, or `require_second_pair_of_eyes`); your email, role
   and tiers, with "Based on your instance permissions" when the user sees more than one space (**[today]**
   computed from `/auth/me`; **[with A2]** exact); each downstream env (BFS over `GET /graph`: `always` →
   "will plan after this apply", `on_output_change` → "plans if `<outputs>` change", `never` → omitted),
   and when it already holds an unconfirmed plan, that the new one waits behind it. "Who may still
   confirm" is a rule, not names, until A3.
4. **Actions**, right-aligned, in this order: Cancel run / Stop run / Stop apply (ghost) · Discard
   (ghost) · **Confirm** (amber — the `decision` button variant, also used only by a rollout's Approve and
   by the typed-name submit that turns a safety switch off, §5.7) · Plan again (terminal runs) ·
   next-decision arrows (desktop).
5. **Refusals**: the reasons of every disabled action, in plain sight under the bar, with a help link.
   **Ask for review**, when the viewer cannot confirm but someone else can, opens the Discussion tab with
   a prefilled comment.

**Action availability and disabled reasons** — an action that does not apply to the run's state is
**not rendered**; an action that applies but is refused is rendered **disabled with its reason as
visible text** under the bar (and as `aria-describedby`), never only in a tooltip:

| Action | Rendered when state is | Disabled when (reason text) |
|---|---|---|
| Confirm | `unconfirmed` | account disabled ("your account is disabled"); role not approver/admin ("approver role required"); no allowed tiers ("no allowed tiers — you cannot confirm applies"); `env.tier ∉ allowed_tiers` ("tier prod is not in your allowed tiers (dev, staging)"); `type=destroy` and not `can_destroy` ("destroy permission required"); `used_mocks` and not `allow_mock_apply` ("mocked inputs — apply is disabled on this environment (allow_mock_apply is off)"); `used_secret_fallback` and not `allow_fallback_apply` ("a secret came from a fallback — apply is disabled (allow_fallback_apply is off)"); four-eyes and `trigger_user_id = you` with `triggered_by=manual` ("you triggered this run; four-eyes requires someone else to confirm") |
| Discard | `unconfirmed` | role reader ("writer role required") — SPECS §2.3 |
| Cancel run | `queued`, `confirmed`, `unconfirmed` — ends the run at once | role reader |
| Stop run | `preparing`, `planning`, `checking`, `running` (a read-only command) — asks the worker to stop the tool (SPECS §4.1); the run ends when the worker reports; "Stop again" once requested | role reader |
| Stop apply | `applying`, or a `running` mutating command — **two clicks**: the first turns the label into "Stop the apply? It may be left partly applied — click again" for 6 s | role reader, plus the apply right (role, tier, destroy — not the mock/fallback/four-eyes gates) |
| Plan again / Re-plan on head | any terminal state ("Plan again", in the bar; on phones in the page flow); `unconfirmed` with a stale plan ("Re-plan on head", in the stale banner) — `tracked` and `destroy` runs only | role reader |

Whatever the client computed, when the API refuses an action its `detail` is shown verbatim in a
`failed-tint` banner under the bar (inside the confirm popover when it is open).

**Friction proportional to risk** (unchanged in substance): an authorized apply on an ordinary env =
one click (the button shows a spinner, double submission impossible). On a **four-eyes env** (as
above), for **any `destroy`**, or when **the plan could not be displayed**, Confirm opens a **popover anchored to the button** (a bottom sheet on
mobile) containing: the plan summary in big mono; the **list of destroyed and replaced addresses**
(from PlanDiff — never truncated, scrolls if long); the cascade preview; the stale-plan caveat when
the plan's commit is behind the branch head; a warning when the plan could not be displayed; and a
text field "Type `demo-network/prod` to confirm" — **`stack/env` since the 2026-12 UX review**: every
stack has a `prod`, so the env name alone proved nothing about *which* prod. The submit button reads
"Confirm apply on demo-network/prod" / "Confirm destroy on …" and is enabled only when the typed text
matches exactly. An API refusal is shown inside the popover, not behind it. The popover is a misclick safeguard, not a
permission check (`can_apply` is still evaluated by the API).

**Banners** (between the bar and the tabs, at most one of each, in this order):

- **Stop requested** (neutral): while an executing run has `cancel_requested_at` — "Stop requested — waiting for the worker." and what the worker does (interrupts the tool as a Ctrl-C would; the run ends when the worker reports it).
- **Failed during apply** (`failed-tint`, red `✕`): "Failed during apply — infrastructure may be partially changed." + the run's error + "Jump to first error". A stop during apply (`error = canceled_during_apply`) reads "Stopped during apply on request — infrastructure may be partially changed." with "Review what was applied before planning again".
- **Failed** (other phases): the bar already says that nothing was applied, so the banner says only what it adds — "`<check>` failed at `<stage>`" with its output and a link to where the hook is defined, else the run's `error` in words, else "Failed at `<segment>`"; "Jump to first error".
- **Stale plan** (neutral): when the run is `unconfirmed` and `env.head_sha ≠ run.commit_sha` — "Plan computed on `2af0351`. The branch head is now `125304e` (N commits ahead / ahead)." + **Re-plan on head** (= Discard + new tracked run, two audited calls). Confirming stays possible and still applies the planned commit — said in the same paragraph ("Confirming still applies exactly `2af0351`."), so the banner takes one line on desktop.
- **Waiting for another run** (neutral; `mock-tint` when that run is an unconfirmed mocked plan): "Waiting for run X (applying) to finish — it holds this environment.", and what frees it: its end, its decision, or, for a mocked plan that cannot be applied, discarding it.
- **Queued** (neutral), when no such run is known: the `blocking_reason` from `GET /queue` in words ("Waiting: the environment is locked.") + "Open the queue".
- **A run waits behind this one**: on a mocked plan (`mock-tint`), when X may be applied, "A plan with real inputs (run X) is waiting behind this run." + **Discard this run**; otherwise — a pull request's plan and a drift check included — (neutral) "Run X is queued behind this one."
- **Mocked** (`mock-tint`, `◆`): which input used a placeholder and why ("This plan used a placeholder for `vpc_id` because network/dev had no real value yet."), the state of each upstream env, whether the plan can be applied here, and "How mocks work".
- **Without secrets** (neutral), on a pull request's plan: the names of the secrets it did not get ("This plan did not get a secret: `GITHUB_TOKEN`."), that it can fail or show changes that are not real, and "Secrets and pull requests".
- **Fallback** (`decision` tone, `◈`): "A secret came from a fallback, not the real source." + whether `allow_fallback_apply` lets it through, and "How secret fallbacks work".

**Tabs** (URL `?tab=`); the default tab depends on the state: Plan for `unconfirmed` and finished
tracked runs, Logs (following) for live runs, Logs at the first error for failed runs.

- **Plan** — `PlanDiff`:
  - Summary line in big mono (`+4 ~0 −1`, zeros neutral), then groups in a fixed order: **Destroy**, **Replace**, Create, Update, Read, Move, Other (e.g. "will no longer be managed"), then "**Tag-only updates · n**" and "Changes to outputs" collapsed, the tool's summary line, and the plan legend as printed (collapsed).
  - **The Destroy and Replace groups are always expanded, and cannot be collapsed, filtered out or scrolled away by search** — search highlights in them, filters the others.
  - A resource row: action glyph + label, address in mono, a one-line hint (`2 attributes`, `forces replacement: ami`). The address wraps only at its structure (after `.` and `/`, before `[`), never inside a name; below 640 px the hint takes its own line under the address. Expanded: the attribute diff in `bg-sunken`, one line per attribute (`+ − ~` with diff tokens), `(sensitive value)` as tofu prints it, never a reveal.
  - Tag-only = an update whose changed attributes are all `tags` / `tags_all` (or nested under them).
  - Search (`/`, URL `?plan_q=`) on addresses, attribute names, values, notes and outputs, with a match counter; a resource that matches opens.
  - **[today]** parsed from the `section="plan"` log block (`tofu show -no-color`): blocks start at `  # <address> will be created | updated in-place | destroyed | must be replaced | read during apply | has moved to`. Anything the parser does not recognise is shown verbatim in a "Plan output the parser did not recognise — shown as printed" block **above** the groups, so no line is ever dropped; if the block is missing (older run, failed plan) the tab says so and links to the logs. When the logs cannot be loaded, it says "Plan unavailable — do not confirm blind", with Retry. **[with A1]** from `resource_changes`.
  - Resource rows accept a comment anchored to the resource (`anchor.kind="resource"`, SPECS §16.2); its threads and the composer sit under the row.
- **Checks** — one row per check (`results`, SPECS §8.3; older runs fall back to `checks`): status badge, stage (`—` when not recorded), name, output (pre-wrapped mono). A plan-stage `warn` adds "manual confirmation required" in amber; an apply-stage `warn` adds "after confirmation — informational", neutral. The tab label carries the counts in words ("2 passed · 1 warning").
- **Logs** — `LogViewer` (§5.3), 70 vh tall (60 vh on phones); the tab label carries `✕ n` when error lines were found.
- **Inputs** — each input's name with its `ProvenanceBadge`; values that are not the real thing (mock, fallback, override) or were not passed (withheld) listed first, and `◆ n` mocked inputs in the tab label. Values are not kept on the run, so none is shown; sensitive values are never shown anywhere.
- **Discussion** — general threads + resource/line-anchored threads (SPECS §16); open-thread count in the tab label ("1 open"), **neutral** (advisory, SPECS §16.4).

**Next decision**: `]` / `[` and the arrows in the bar walk the user's *needs you* list (same source as
the attention zone) and always open the target's Plan tab.

**Live updates**: the badge, rail, banners and bar update in place on WS events; a polite live region
announces state changes ("Run is now applying."); focus never moves.

**Desktop bar layout**: the actions stay on the headline's row, at the right; the text wraps in its own
column beside them and never pushes them to a row of their own.

**< 768 px**: the actions are docked above the bottom bar with 44 px buttons (Confirm stretches, Discard
and Cancel/Stop stay visible beside it); the dock disappears when no action applies. The bar's text part
stays in the page flow and scrolls away, so the plan gets the screen; Plan again stays there too, and the
next-decision arrows are hidden. The confirm popover becomes a bottom sheet; tabs scroll horizontally
between edge fades, the active one kept in view (a deep link to `?tab=discussion`). Below 1024 px the
rail is the horizontal strip above the tabs (§2.2). The header condenses to two lines: the title, then
one line `sha · trigger · age · "message"` (message truncated; branch, author, timeline, rollout and
command are left to the desktop header).

### 5.3 Log viewer (`LogViewer`)

- `bg-sunken`, JetBrains Mono 13 px on 24 px rows (§7 target size), virtualized (`react-virtuoso`), ANSI rendered with `anser` mapped onto tokens (red → `state-failed`, green → `state-finished`, yellow → `text-primary` bold — not amber, blue → `state-running`, magenta → `mock`, cyan/white → `text-primary`, black → `text-secondary`).
- **Order and sections**: chunks are ordered by lifecycle phase (`preparing`, `planning`, `checking`, `applying`, `running` — the phases of one run never interleave), then `seq`. Not by timestamp: line times are `HH:MM:SS` without a date. (The API orders by phase *name*, so `checking` would come first, AUDIT §6.) Sections = consecutive runs of the same `(phase, section)`: `null` → the phase's name ("Prepare", "Init & plan", "Checks", "Apply", "Command"), `plan` → "Plan output", `hook:<name>` → "Hook · <name>". Section header: chevron, name, line count, duration, and `✕ Failed` when the section holds an error line or a failing check has that hook name. No per-line prefix.
- **Gutter**: line numbers per phase (`planning.87`); click = sets `?line=planning.87` and copies the URL; on arrival the line is highlighted and centred.
- **Follow tail** on by default while the run is live; any upward scroll suspends it and shows "Resume following (N new lines)".
- **First error**: lines starting with `Error:` / `│ Error:` (ANSI codes allowed before it); "First error (n)" (`e`) in the toolbar, and a `✕ n` count on the Logs tab. A failed run opens the Logs tab at its first error, else at its failing hook's section.
- **Search** `⌘F` / `/` when the viewer has focus: highlight, counter, `n` / `N` (Enter / Shift-Enter in the field).
- **Toggles**: timestamps (`t`), wrap (`w`, on by default), full screen (`f`), "Save" — a client-side text file of the loaded lines **[today]**. The API now serves `GET /runs/{id}/logs/download` (A10) from either storage tier; the viewer does not use it yet.
- **Streaming**: on a WS signal `{phase, max_seq}` fetch `GET /runs/{id}/logs?phase=&after_seq=<last>` and append (one fetch in flight per phase). The model (`lib/logModel`, `LogModelBuilder`) is incremental: an appended chunk costs its own lines only — no re-sort, no re-scan of earlier lines — and the order is rebuilt only when a chunk arrives before one already shown or the list is replaced. Search strips ANSI once per line; the plan section keeps its identity while apply lines stream, so the run page parses the plan once, after the run leaves `planning`. Logs of a run archived to object storage are served by the same endpoint, transparently. Comment-on-line affordance: a comment button revealed on hover / focus of a line (always visible on coarse pointers).
- **Mobile** **[not built yet]**: the toolbar collapsed into a menu, the sections collapsed except the failing one. Today the toolbar wraps and the search takes a full row.

### 5.4 `/s/:space/graph` and run groups

- react-flow, dagre left→right. **Filter** by env name and tier (URL), applied to the graph and the list alike.
- **Node** = a 260 px card: `stack / env`, the tier `Pill`, then the `EnvCell` content (badge, age, modifiers). Nodes are focusable in topological order with `aria-label` = env name + summary. Click / Enter opens the **node drawer** (a modal sheet from the right): env summary, Open environment, Open run, Plan (writer+, when no run is active), what it receives and from where, what it feeds, its published outputs (sensitive masked).
- **Edge label** = the output names it carries (the first two, then `+n`), or "no outputs passed", from the downstream env's dependency references (fetched lazily per visible edge). Edge style: solid `text-secondary`; **dashed magenta, labelled `◆ mock`, only when the downstream env's primary run consumed a mock for one of the edge's inputs** (`variable_provenance[input] = "mock"`); a reference with a mock *defined* but unused adds a small neutral `◇` to the label. The policy (`on_output_change`) is shown in the list view and the node drawer.
- React Flow's controls, labels and background are re-skinned onto tokens (no library default colour).
- **List view** (`?view=list`, the default on phones): the full equivalent — a table sorted by upstream, with columns Upstream, Downstream, Outputs → inputs, Policy and Mock (consumed / defined), and the same filter. Sortable columns and expandable rows are **[not built yet]**.
- **Run groups**: the API exposes `run_group_id`, `parent_run_id`, `run_group {id, status}` and `triggered_run_ids` on `GET /runs/{id}` (SPECS §9.2). **[today]** the run page uses them to link a cascade run to its parent and an apply to the runs it triggered. **[not built yet]**: highlighting on the graph the runs an apply started, and the group view (same graph, nodes colouring live, a group header with progress).
- **Auto-link by name** moves to a secondary "Link stacks…" action (writer+) in a dialog.

### 5.5 `/queue` — the execution queue

The visual answer to "why isn't my run starting?". In the nav, with a count badge when a run has
waited more than 2 minutes — a bulk plan's runs (§5.13) excepted: they are meant to wait.

- Three groups: **Executing** (`preparing`, `planning`, `checking`, `applying`, `running` — worker name, phase, duration), **Waiting for a worker** (`queued`, `confirmed` — age, blocking reason), and a banner "**N runs await a human decision.**" + Open Overview (unconfirmed runs are not in the machine queue). A run that has waited more than 2 minutes says so next to its age ("over 2 min").
- No WebSocket channel carries the queue: the page polls `GET /queue` every 3 s (the nav badge every 15 s). For an admin it also follows the pools' `launch_event` signals (`pool:<id>`), so `launching` / `launch_failed` change as soon as a launch does.
- Every row resolves names: `stack / env`, run short ID, type, worker name. Type and ages come from the entry itself (`type`, `created_at`, `claimed_at`), never a request per row: the nav badge reads the queue on every page.
- Blocking reasons in words with a link: `another run is active on this environment → run 01a1276c`, `the environment is locked` (§5.8), `no worker matches this run's labels → workers`, `apply affinity reservation (worker vm)` (no countdown), and for a run set aside after a transient job-build failure (SPECS §7.2 claim backoff) an hourglass glyph + `backing off after 2 transient failures preparing its job — next try in 38s`. A run only an on-demand pool can take (SPECS §7.6): a rocket glyph + `starting an on-demand worker` (+ `— last wake-up failed: HTTP 403` in red mono when the API reports one), or a ✕-circle glyph + `the on-demand worker launch failed — <error verbatim>`, both `→ workers`.
- Filter by stack/env/pool (URL).
- When the run holding the environment is an unconfirmed plan, the reason says so ("a plan on this environment awaits a human decision → run …"): the wait is on a person, not a machine. A claimable run reads "claimable — waiting for the next worker poll", or "no worker is online → workers" when `/health` reports none (from the API's `blocking_reason`; the names still need A11).
- On phones each run is a card with the same labelled fields as the table columns.

### 5.6 `/audit`

- **Admin only** (SPECS §2.4 residual): hidden from the nav for other roles; a direct visit says "The audit journal is restricted to administrators" (AUDIT A9).
- Dense chronological table: ISO timestamp (local, with its UTC offset, `tabular-nums`; relative on hover), actor (email), action as plain medium-weight text, **target as a link** (`run 01a1276c · demo-network/prod`, resolved from `target_kind`/`target_id`), context summarised (`+4 ~0 −0`, `tier prod`, `commit 2af0351`). A system `run.confirmed` under a rollout's approval reads "auto-confirmed under the rollout approval of alice@…" (SPECS §21.5) — never as alice's confirm. The CSV export carries the context as a JSON column.
- `run.confirmed`, `run.applied` and destroys have a slightly contrasted row (`bg-raised`).
- `auth.login` / `auth.refresh` / `auth.logout` hidden by default ("Show sign-ins" toggle) — they are 90 % of the volume. Older events load on demand ("Load older events").
- Filters (all in the URL, mapped to the API's `actor`, `action`, `target_kind`, `target_id`, `from_`, `to`): actor, action (grouped select by domain), target (a kind, then a picker for stacks and environments or an ID field for the other kinds; an environment's trail includes its runs' events), period. CSV export on the right with the same filters. On phones each event is a card.

### 5.7 Forms, configuration and dangerous switches

- One column, max 560 px, labels above (eyebrow), help in `text-secondary` under the field.
- Mono fields are for paths, URLs, code, keys and identifiers only (§3.3); a name (stack, env, set, pool) is typed in Sans.
- **Config list items are uniform** (variables, hooks, notifications, secret sources): a bordered row with metadata badges, **Edit** and **Delete** as text buttons (icon + label). Editing is in place. A sensitive value is never pre-filled (write-only): its edit field stays blank with a "leave blank to keep" hint. Secret sources expose **Rotate token** the same way.
- **Friction table** (v2) — the strength of the confirmation follows the blast radius:

| Action | Confirmation |
|---|---|
| Delete a stack, an environment, a worker pool, a variable set, a tier | type the name (dialog); the dialog says cloud resources are not destroyed and what goes with it, and refuses up front while a run is active |
| **Discard** or **Cancel** a run on a protected env, on a four-eyes tier, or a run someone else triggered (2026-12 UX review) | confirmation popover anchored to the button (not typed); elsewhere one click. The terminal headline names who discarded / canceled |
| Move an environment to a tier that drops four-eyes or widens who may apply; turn **off** managed state on an env that has state | type the env name (dialog stating the effect) |
| **Turn off** `requires_four_eyes` on a tier, `protected` or `require_second_pair_of_eyes` on an env; turn **on** `allow_mock_apply` / `allow_fallback_apply` on an env or `repo_hooks_at_apply` on a tier | type the tier / env name (dialog that states the consequence: "Members who trigger a prod run will be able to confirm it themselves"); its submit is the amber `decision` button |
| Remove an environment's cloud integration (admin only; its runs fall back to static credentials) | type the env name |
| Force-unlock a state (admin only; hidden for others, and offered only while a state lock is held) | type the env name; the dialog shows the lock ID, its holder run (or "no run"), operation, who and since when |
| Change a user's role, allowed tiers or `can_destroy` | staged edit + "Save" with a summary of the change ("bob: + prod in allowed tiers") |
| Delete a variable, a hook, a notification target, an attachment | confirmation popover anchored to the Delete button, button labelled "Delete variable region" |
| Rotate a worker pool's token, revoke an API token, disconnect a GitHub account | confirmation popover that says what stops working, button labelled with the object ("Rotate the token of default") |
| Approve a rollout (SPECS §21.6) | dialog listing every member env with its tier and the gate ("creates-only plans will be applied without asking again, for 24 h"); type the rollout's environment name |
| Turning a safety switch **on** (four-eyes on, protected on, repo hooks at apply forbidden) | none (one click; reducing risk has no friction) |

- Wizard (new stack): numbered steps; each step independently validatable (the repo check runs at step 1).

### 5.8 Stack page and environment page

**Stack page** `/s/:space/stacks/:stack` — tabs **Environments** and **Settings** (sections general,
variables, hooks, notifications, secret sources; URL `?tab=settings&sub=`).

- Environments = a table, one row per env: the env name (link to the env page), `EnvCell`, tier, branch, deployed commit, protections (`Pill`s: Four-eyes, Protected, Second pair of eyes, Autodeploy); branch, deployed commit and protections are hidden below 768 px. Row actions (Plan, Open) are **[not built yet]**. "Add environment" (writer+) opens a dialog that suggests the tier from the name and lists the repository's branches.

**Environment page** `/s/:space/stacks/:stack/envs/:env` (new in v2):

- **Header**: `stack / env`, `Pill`s (tier, Four-eyes, Protected, Second pair of eyes, Autodeploy, Managed state); a summary strip with the env's `EnvCell` (active run or last outcome), branch, deployed commit and head (`↑` when ahead; a Refresh button, writer+), drift (`≈ Drift` + "see the drift" → drift run, or "No drift detected · checked 1h ago" for an `in_sync` env / "Drift not checked yet" while `drift_status` is `unknown` — nothing to compare yet, even if the scheduler stamped a check time / "Drift detection off"), a state changed outside Stackd (`⇄ Changed outside` + "serial 41 expected, 43 found · 2h ago", "seen by this run" → the run that saw it, and *Acknowledge* for a user passing `can_apply`, SPECS §19.7), lock.
- **Primary actions** (writer+): **Plan** (primary button), and a "More" menu: Plan with downstream (`with_downstream`), Plan with options… (target or replace given addresses, SPECS §3.5), Promote from a sibling… (SPECS §9.7), Run a command… (allowlist, SPECS §4.3), New environment from… (this env preselected as the model), Roll out every “<name>” environment… (SPECS §21, DESIGN §5.11) and Plan a destroy… (shown only with `can_destroy`; opens a dialog explaining the run will need typed confirmation at apply, and accepts target addresses).
- **First steps**: an env that never ran shows what to do next (review the inputs, then Plan) instead of an empty history. After its first successful apply, a "First apply on dev done" banner offers **Promote to staging** (the next env of the stack).
- **Tabs** (URL): **Runs** (default) — history table: run short ID, kind (`tracked`, `destroy`, `PR`, `drift`, `command`), outcome badge, mini rail (hidden below 768 px), commit, trigger (who/how), start, duration; filter by kind (`?kind=`); paginated client-side, 50 at a time **[today]**. **Inputs** (Resolved with provenance / Environment overrides / Discover inputs), **Outputs**, **Dependencies**, **State** (the held state lock from `GET …/state/lock` — `⚿ locked` held by run `<link>` · operation · who since `<age>`, or "not held"; refreshed on the env's run events + a 60 s poll; it is the `state_locks` row, not `env.locked` — then versions; force-unlock admin-only per §5.7), **Settings** (side nav: General, Protections, State, Variables & labels, Hooks, Notifications, Cloud (OIDC), Danger zone; it holds the name, tier, branch, the "Lock this environment" checkbox, flags with the §5.7 friction, backend config, variable files (one repo path per line, in `-var-file` order, SPECS §3.4), labels, hooks, notifications, cloud integration (OIDC) — an empty state explaining the static-credentials fallback, with "Configure OIDC" for instance admins; then the default plan/apply roles (optional next to a named profile), region and session duration; the profiles **inherited from the space** in a read-only table with a link to Settings → AWS profiles — they replace the empty state, and a row of the same name in the environment is marked "Replaces the space's" and leaves that table; a **state backend identity** sub-section, shown only for an unmanaged backend (`managed_state=false`; otherwise one line: managed state needs no AWS identity), editing the profile `init` uses for the state — its name and roles, it is one of the named profiles; then the other named AWS profiles as rows of name + roles + region, SPECS §10.6; errors under their field, mirroring the API's rules, the API's 422 shown as is; the shadowed-static-credentials warning as a banner; Save, Test plan roles and Remove integration (typed env name, §5.7); Test plan roles shows a summary banner — red for a refused role of the environment's own only; refused profiles of the space get a `decision` one, linking to the space's profiles — then one row per plan role — default, each profile, the state one marked "state backend" — with an `assumed` (✓) or `refused` (✗) badge and the assumed role ARN or the STS error verbatim, then each apply role as "Not testable from the UI (requires an apply-phase token)"; read-only with its reason for anyone but an instance admin; below, for every reader once an integration is saved, a collapsed **AWS setup** section fetched on first open (`GET …/aws-setup`, SPECS §10.3): its warnings as banners, issuer and audience (copyable), the plan/apply subjects, one OIDC provider ARN per account (copyable), one block per role — ARN, phase badges (a role in both phases in the decision tone), "state backend", what uses it — with its trust policy as JSON and a copy button; for a state profile, inputs for bucket, key prefix, KMS key and lock table that only substitute the placeholders in the displayed permission templates (never sent, never stored), each role's policy and its optional statements copyable; the API's notes last), and a **Danger zone** as the last section (admin only: delete environment, typed name).
- **Lock this environment** (a checkbox in Settings → Protections, `Environment.locked`): while it is on, no plan nor apply starts and a job already running goes on; new runs wait with the reason "the environment is locked", and the env carries the `⚿ Locked` modifier everywhere. It is not the state lock of the State tab, which a running job holds and which only a force-unlock clears.
### 5.9 `/workers` — workers & pools

- Health strip: API status, database, workers online/total, runs active/queued, "Warnings & errors" among the recent log lines (with "Show them") — values in `text-primary`; only a failing check is red. No green for "ok" (telemetry is neutral, §3.6).
- Workers grouped by pool (`n/m online`, pool labels): name, status (`● online` neutral, `✕ offline` in red — an error), last heartbeat (relative), labels, runner (`docker` / `local` / `isolated`), agent version, Diagnostics / Logs actions (admin).
- Pool management (admin): **New pool** creates the pool **in the current space** unless another is picked in its Space field (a pool serves one space, shown on its header, and cannot change it later); its token is shown **once**, with the commands that start an agent, and hashed at rest. Per pool: **Labels…**, **Rotate token…** (confirmation popover; the new token is shown once), delete (typed name, §5.7).
- Launch settings (admin, SPECS §7.6): the create form and a per-pool **Launch settings…** dialog choose the mode with labelled radios (Manual / On demand, each explained); on demand shows the wake-up URL, the wake-up key, max launches and the OpenTofu/Terraform versions (exact releases, comma-separated), checked under each field as the API does — https required when `/health` reports `env: production` —, the API's 422 field errors (`errors[].loc`) shown under their field too, with a one-line alert pointing at them (a banner lists those with no launch field). The key is write-only (§5.7): a stored one reads `● set` with **Replace key**, never a value; it can be removed only once the pool is manual. Fields of a manual pool are hidden and neither checked nor sent (kept for a switch back). **Test wake-up** probes the *saved* URL and key — disabled with its reason while either has unsaved edits — and shows the outcome inline (✓ status, or a `failed` banner with the error).
- Recent launches (admin, an on-demand pool's **Launches** toggle; one pool at a time, `?launches=<pool id>`): state badge with glyph + label — `○ pending` queued grey, `◐ launched` / `◐ registered` running blue, `■ done` neutral (never green: it says nothing of the job's outcome), `✕ failed` red — created, step times (relative, absolute on hover), wake-ups, the task id (last ARN segment, full on hover, copyable), the worker (→ its platform logs), the motivating run, the error verbatim (a pending launch: `last wake-up: <its failure>`). The panel subscribes to every pool's `pool:<id>` channel: a `launch_event` invalidates that pool's launches and the queue; the open list keeps a 60 s safety-net poll; closed, it does not poll.
- A one-shot worker (registered for a launch) carries a `↯ one-shot` badge next to its name; for an admin it opens its pool's launches.
- Platform logs (admin): HTTP status and level neutral; `ERROR` / `CRITICAL` and 5xx in red; the worker long-poll on `/worker/v1/jobs/claim` is labelled "long-poll" and excluded from the "slow" highlight.

### 5.10 Variable sets, settings, login, notifications (new section in v2)

- **Variable sets** (`/s/:space/variable-sets`): one row per set with how it reaches envs ("Auto-attached to every environment", "Rule team=payments", "3 explicit attachments", "reaches no environment yet"); the set opens its page (`/s/:space/variable-sets/:set`) with tabs Variables / Attachments / Settings (`?tab=`). Delete per §5.7.
- **Variables editor** (variable sets, stack variables, environment overrides — one component): the two kinds (SPECS §3.3) are named by what they become, never by the bare API value — **Terraform variable** (badge `var.<name>`) and **Shell environment variable** (badge `$NAME`), because "environment" alone reads as a Stackd environment. The list is grouped by kind, each group with a one-line explanation; the add form picks the kind with labelled radios, explains the chosen one and previews the reference (`Used as var.region`). `hcl` is offered for terraform variables only.
- **Settings** (`/settings`): one section at a time, picked in a side nav (200 px; wraps above the content on a phone) grouped by scope — **You** (Preferences), **Instance** (admin only: Spaces, Tiers, Users, Service accounts, GitHub), **Space** (Members — an admin of that space —, AWS profiles and Configuration, under **one** space picker they share, defaulting to the active space), **About** (Deployment). The section and the space are in the URL (`?section=&space=`, §4); a section the user may not see falls back to Preferences. Unsaved edits ask for confirmation before any in-app navigation: a link, a space picker, the command palette, a `g` shortcut. **Preferences** for everyone (theme: follow the system / dark / light; keyboard: single-key shortcuts on/off — in memory, for the tab only, until A8) and **Deployment** for everyone (environment, version, database status). Admin only: **Tiers** (one row per tier: name, its two safety switches stated in words — `four-eyes` badge or "single confirmer", `repo hooks at apply` badge or "platform hooks only at apply" — and the envs using it; the actions in one **⋯** menu: tighten a switch in one click, weaken it with §5.7 friction, move up / down (display order only), delete per §5.7), **Users** (people only — role, allowed tiers, `can_destroy`, disabled — staged edits, §5.7; service accounts are managed in their own section), **Service accounts** (SPECS §23: list with the instance role — a `reader` / `writer` select saved by an explicit **Save role** —, `disabled`, active token count; "New service account" dialog — name, reader/writer; per account a **Tokens…** dialog listing name, prefix, status badge `active` / `expired` / `revoked`, expiry, last use, with **New token** — name, 1–365 days — whose raw value is shown **once** in a read-only field with a copy action and "you won't see it again", held in the dialog's state only and dropped when it closes; **Revoke…** behind a confirmation popover; **Disable…** behind a popover, Enable in one click; the section says plainly that a service account plans but never confirms an apply), **Members** of the picked space (per-space role and tiers, overriding the instance defaults; the add picker groups People and Service accounts; a service account carries a `service account` badge and no tier or destroy right). **AWS profiles** of the picked space, for every member (SPECS §10.6): one row per profile — name, plan role above apply role (side by side, the fields would cut the ARNs before the role's name), region — in the same table as an environment's; an instance admin edits the rows and saves the set whole (errors under their field once touched, a banner naming the profiles about to go away, the unsaved-changes guard; the form follows the stored set until something is edited — if it changes after that, a banner says so, Save is blocked and one button loads the current set), anyone else reads them with the reason; then a collapsed **AWS setup**, whose documents are generated for the tiers ticked, none by default. For a **space admin** (an instance admin, or anyone whose space membership list answers): **Configuration** of the picked space (SPECS §22) — **Export configuration** (a JSON download through an object URL), **Import configuration…** (dialog: pick a `.json` file, read in memory; **Run a dry run** → report: counts, secrets to fill first in an amber banner, warnings, skipped with the reason in words, changes grouped by op then kind with the changed fields, unchanged collapsed; **Apply import** only after a dry run → the final report, a created worker pool's token shown once like an API token; a 422 lists the fields at fault, never their input).
- **Spaces** (Settings, admin only): one row per space (name, description, number of stacks, link to its members) and **New space** (a dialog: name, description; it says that a space cannot be renamed or deleted and needs its own worker pool), which then opens the new space's Members.
- **Members** (Settings, an admin of the space): an instance admin picks from every user and service account and sees which values override the instance defaults; an admin of the space only picks from the people directory (`GET /users/mentionable`): the defaults and the service accounts are the instance admin's.
- **GitHub** (Settings, admin only; SPECS §18.2): one row per connected account — link to its App, installed or not (glyph + word), whether webhooks arrive, the space that may use it (select), **Check installation**, a link to choose its repositories on GitHub, **Replace App…** (a dialog, for an App deleted on GitHub or whose key leaked: GitHub creates a new App for the same account, and the stacks stay connected), **Disconnect…** behind a confirmation popover (the API refuses while a stack uses it, and names them) — then the connect form of §5.12.
- **Login**: brand mark, "Sign in with Google"; in dev, the personas show email and role (their allowed tiers need A12). A lost session says "Your session expired. Sign in again."; dev login then returns to the same page, Google to `/`. Offline, a banner says so.
- **First-login walkthrough**: a short dialog tour (overview, stacks and environments, runs, permissions, dependencies…) shown until the user completes it; closing it in any way completes it, persisted server-side (no browser storage).
- **Notifications** (bell popover, Radix): each item names what and where ("Run failed · demo-dns/dev · 6m") and links to the run (Logs at the first error for failures, Discussion for mentions and replies) — a rollout notification (`rollout_paused`, `rollout_succeeded`, `rollout_failed`, `rollout_upstream_changed` "Upstream applied under a rollout", SPECS §21.7) to the rollout page. Groups: **Waiting for you**, **New**, **Earlier**; items about the same run fold into one line. Opening the popover marks nothing: an item is read when it is opened, or with "Mark all read"; each can be dismissed, and "Clear read" removes the read ones. A decision someone already took moves to Earlier ("Was awaiting your decision") and is not counted. The bell badge counts unread, up to `9+`, neutral (not violet, not amber).

### 5.11 Environment clones and rollouts (SPECS §21)

**New environment from…** (overview header action, and the env page "More" menu with that env
preselected as the model — the same label in both places; writer+): a dialog, one column (§5.7).

- Fields: reference environment name (select of the names present in the space), new name,
  stacks (checklist, default every stack with the reference — the ones without it listed, disabled,
  with the reason; at least one must stay checked), overrides (tier, branch, labels as `key=value`,
  comma-separated — the value is everything after the first `=`; a malformed pair is shown inline
  under the field and blocks Review, never dropped silently), "Copy cloud integration" (admin only).
- **Live hint** under the labels (a debounced `dry_run` of the request as typed, SPECS §21.2): which
  variable sets the labels will attach ("new" in words when the model does not get it, the stacks
  named when not all), the model's items **not copied** because they would shadow a key of such a set
  (variable or set attachment, the key and the set named), and the envs whose **autodeploy is forced
  off** (with the reason: protected, or secrets/settings left to fill). Text only — no colour carries it.
- **Preview before create** (a `dry_run` of the same request): first, the response's `warnings` as
  an `info` banner "Check before creating", one line each starting with "Warning:" — an edge from the
  model of a stack left out of the checklist ("app/prod-euw3 will depend on network/prod — the model
  itself, in a stack not cloned, not a shared environment"), a tier override away from the model's
  tier (from → to, and the secret references, set attachments and cloud integration it keeps). Then per
  stack, what is copied and what is
  not (§21.2 table, as text, plus the hint above), the dependency edges that will be created
  (upstream → downstream, marked "shared upstream" or "model of a stack not cloned" in words — never
  the same label for both), and what the user will still have to fill
  (sensitive variables — each with the lower-scope value it resolves to meanwhile, when there is one
  — static fallbacks of secret references, cloud integration). Create = one request.
- After create: a summary with the `missing_secrets` as a checklist linking to each env's Inputs tab,
  and the primary button **Roll out prod-euw3…**, which creates the rollout (awaiting approval) and
  opens its page. The env page's "More" menu has the same action ("Roll out every `<name>`
  environment…").

**Rollouts list** `/s/:space/rollouts` (side nav): one row per rollout, state badge, `done / members`.
On the overview, a banner per rollout awaiting approval, paused or running, linking to its page.

**Rollout page** `/rollouts/:id` (space-less, like `/runs/:id`; linked from the overview banners, the
list, the notifications and every member run):

- **Header**: environment name, state badge (`StateBadge` vocabulary: awaiting approval = decision
  amber, running, paused = decision amber, succeeded, failed, canceled), creator, approver and approval expiry
  ("approved by alice · expires in 21 h"), actions: **Approve…** / **Approve again…** — shown when
  the API says an approval is what the rollout waits for (`approvable`: the first approval, or a
  re-approval after an expiry, a lost right or a member changed since the approval); replaced, for
  a viewer who may not approve, by the reason (four-eyes against the creator, a tier they lack) —,
  Retry (failed), Cancel. The approval dialog (§5.7 friction) says what it lets through: plans that
  only create, in environments never applied, on the commit the first plan of each stack fixes;
  everything else stops for a human.
- **Paused banner**: the pause reason in words — "a plan needs a human confirmation", "the approval
  expired: approve again to go on", "the approver may no longer apply on a member: approve again",
  "a member's tier, protection or four-eyes changed since the approval: approve again".
- **Body**: the members as **columns per level** (an ordered list of levels, left → right, each a
  list of member cards — the accessible structure is the markup itself): env link, tier and
  `protected`, status badge (label + glyph, never colour alone), the plan summary (`+2 ~0 -0`, `⇣n`
  for imports, any other kind by name: `forget 1`), the run link, **why it is waiting** when it
  stopped ("changes 1 resource", "forgets 1 resource", "consumed a mock", "check warn: infracost",
  "the environment already has infrastructure", "planned commit …, not … the rollout pinned", "its
  tier, protection or four-eyes changed since the approval"), "Confirmed under the rollout approval" for an auto-confirmed
  member, and, before it plans, "Will plan on a mock (…)" when an outside upstream lacks an output.
  The react-flow graph of §5.4 is not reused here.
- Before approval, the page *is* the preview (§21.4): members by level, tiers, and the members
  expected to pause.

**Run page**: a member run carries, in its header line, "part of rollout prod-euw3 · level 2" (a
link), and, when auto-confirmed (`confirmed_via: rollout` on the run, SPECS §21.5 — also for an
earlier run of a retried member), the action bar's who/when reads "confirmed by alice@… (rollout
approval)" — never a plain "confirmed by alice": she approved the rollout, not this plan.

### 5.12 Connect GitHub and import (SPECS §18.2, §18.7)

**Import from GitHub** is a header action of the overview (writer+), and the primary action of a space
with no stack. The page shows one step at a time:

1. **Connect** (admin, no connection yet): organization, the space it is for (this one by default), and
   one primary button, **Connect GitHub**. It leaves for GitHub; `/github/callback` finishes the
   connection, goes straight on to the install page, and `/github/installed` comes back here. A
   non-admin reads whom to ask.
2. **Repository and branch** (the default branch filled in), **Find its stacks**. An App not installed
   shows a decision banner with the link to install it. A link always leads to the repositories granted.
3. **Review**: one row per stack found — name, folder, tool, environments. **Nothing is ticked**: a
   repository can hold a hundred stacks and a pilot starts with a few. The filter narrows the rows and
   "Select all" acts on the rows shown. A ticked row opens: its name (editable, checked as typed), the
   warnings, and per environment its files and a **tier select** whose empty choice reads "Do not
   import". A folder that already has its stack is disabled and names it.
4. The sticky footer's button counts what it will create ("Create 2 stacks, 4 environments") and says
   how many environments are left out for want of a tier. Afterwards: what was created, that no run
   was started, and the next step.

### 5.13 Bulk plans (SPECS §24)

**Choosing.** Writers get **Plan these N environments…** beside the overview's filters: N is what the
filters keep, so filtering *is* selecting. The dialog lists them all ticked, each can be unticked; one
that will wait says why ("locked: planned once unlocked"). The list does not change while the dialog is
open. Its text says what matters: read-only, nothing is applied even with autodeploy, after everyone
else's runs.

**Report** `/bulk-plans/:id` — a link to share. Sections in the order of what there is to do, an empty
one is absent:

1. **To review**: what destroys first, then what changes, then what is only unsure. Each row gives the
   counters and, in words, any reason that is not a counter: only outputs change, a mock, a secret's
   fallback, a check that warned. **Plan to apply** (writer+) starts a normal run and opens it; where
   autodeploy is on, it first says the new plan applies by itself and asks.
2. **Failed**, with the error in words; the header's **Plan the N failed again** starts a new bulk plan
   with only those.
3. **In progress**: "Planning", or why it waits, in the queue's words (§5.5).
4. **Unchanged** and **Canceled**, folded, with their count.

When every environment is unchanged the page says so in one sentence. The header carries the progress
("41 of 187 environments done"), who asked and when, and **Cancel the rest** while some have not started
(confirmed: it names how many; those in progress finish). Live through `bulk_plan:<id>`, at most one
refetch every 2 s. While one runs, the overview shows a banner with its progress and **Open**.

---

## 6. Real-time patterns

- **One multiplexed WebSocket per tab** (a shared hub in `api/stream.ts`): components declare the channels they need (`run:<id>`, `environment:<id>`, `user:<id>`, `rollout:<id>`, `pool:<id>` for an admin); the hub subscribes once per channel, unsubscribes when the channel's last listener unmounts (deferred a microtask, so a remount costs nothing) and re-subscribes after a reconnect. The server tags each signal with its subscription and the hub hands it to that channel's listeners only. The token is sent as the first message, never in the URL; reconnects back off exponentially up to 30 s, except after a server resync close (1012) or the subscription cap (1008), which reconnect within ~1.5 s. **Catch-up on reconnect** (not the first connect): signals sent during the gap are lost, so the hub invalidates every query (the active ones refetch) except those marked `meta.streamed`, and hands each listener a `resync` signal — the run page then fetches every phase's log after its last `seq`. TanStack Query remains the source of truth: WS events **invalidate** queries (they never patch the cache), except logs, which are fetched incrementally with `after_seq` on each signal and merged into the log query (§5.3): one request in flight per phase, a signal arriving meanwhile (or while the whole log loads) marks the phase dirty and it is fetched again once that request settles; every phase is fetched once more when the run reaches a terminal state.
- Slow safety-net polls run alongside the socket (60 s on the overview, stack and env pages and a pool's launches, 15 s on a live run) — no fast permanent polling on socket-backed pages. Pages with no channel poll: the queue (3 s), workers health (5 s, which also carries each worker's pool and launch ids for the one-shot badge).
- A state change is visible everywhere it appears (rail, badges, matrix, attention zone) without a refresh.
- **Connection indicator** in the top bar (`● Live`); on a disconnect a thin "Reconnecting…" bar under the top bar, catch-up on reconnect, never a blocking modal. When the browser itself is offline, the indicator reads `✕ Offline` and the bar says that nothing can be saved.
- No toast for background events (a run that finishes is seen on its rail; the bell receives the notification). Feedback on the user's own actions is inline, next to the control ("Saved.", a banner); there is no toast component, and one would serve only that.
- **Session upkeep** (`api/client.ts`): the access token (memory only) is renewed through `/auth/refresh` at ~80 % of its lifetime; a request that still gets a 401 triggers one refresh shared by every concurrent caller, then is replayed once. A socket closed with **4401** renews the token the same way and reconnects at once. A refused refresh loses the session: the session query goes to `null` and the login page shows. Queries never retry a 4xx (a 403/404 page shows its error at once); a 5xx or network error gets 2 more tries.

---

## 7. Accessibility, states, quality

- **Contrast**: AA on both themes, verified in §3.1 for every state colour over its real backgrounds; non-text UI ≥ 3:1. Re-checked by a unit test that computes the ratios from `tokens.css`.
- **Colour is never the sole carrier of state**: every badge has its label and glyph; the rail has a glyph per status; diffs have `+ − ± ~`. Colour blindness is the nominal case in this trade.
- **Keyboard**: full navigation with the map of §4.3; visible focus ring everywhere — 2 px `focus` outline, 2 px offset (on fills: 2 px offset ring over a 1 px `bg-base` gap). `prefers-reduced-motion`: the rail's pulse becomes a static opacity change, no transitions.
- **Skip link** "Go to content" as the first focusable element.
- **Live regions, never focus stealing**: one polite region per page for state changes (run state, connection, attention count); action results in a polite region too; focus moves only as a result of the user's own action (opening/closing an overlay returns focus to its trigger).
- **Overlays** are Radix primitives (focus trap in modal dialogs, `Esc`, focus return, `aria-*`).
- **Tables and grids**: real `<table>` semantics for lists; the matrix is `role="grid"` with roving tabindex; a sortable header, when one is built, is a button with `aria-sort`.
- **Target size**: ≥ 24 × 24 px everywhere (WCAG 2.2 AA), **44 × 44 px** on the on-call mobile path (run page, attention zone, confirm/discard).
  - Below 768 px, form fields and `md` buttons are 44 px tall and fields use 16 px text (below that, iOS zooms into a focused field); checkboxes grow to 20 px.
  - A link standing alone in a table cell or list row uses `.cell-link` (24 px hit area), so adjacent rows never share a target.
  - Log rows are 24 px tall, so the line-number and comment targets meet 24 px with any pointer (density traded for target size).
  - Nothing is revealed on hover alone for touch: hover-only actions are always visible on coarse pointers.
- **Tabular figures**: `tabular-nums` on any data aligned in a column.
- **Async action buttons**: `Confirm`/`Discard`/`Cancel`/`Plan`/`Re-plan` go into a `loading` state (spinner + disabled, label kept) during the call — distinct from the permission-disabled state, which carries its reason.
- **Empty states** = invitations to act, in the product's vocabulary, with the action when the user has the right. No decorative illustrations.
- **Errors**: factual, in clear technical English, with the way out; the API's problem `detail` is shown verbatim. Never apologies, never vague.
- **Help** is contextual, never a help centre inside the SPA. The user guide (MkDocs, `docs/guide/`) is served by the front image under `/docs/` — the deployed version's guide, no outbound access; in dev, the `docs` compose service (`mkdocs serve`), which Vite proxies under the same `/docs/` path (DEV.md). The UI links to it with `HelpLink` (`ui/primitives.tsx`):
  - **Where**: at the point of a decision or of a refusal, only where the concept cannot be explained in the sentence that is there — a disabled action's reason (run decision bar), a gate banner (mocked plan, fallback secret), a settings group whose switches change who may apply (Protections, State), an empty state whose next step happens outside the UI (registering a worker, defining a stack in a repository). At most **one** help link per block; never on every field, never inside a `<label>`, never in a tooltip.
  - **The UI sentence stands alone**: it states the cause and the way out; the link only goes deeper. A refusal is never just "Learn more".
  - **Link text names the destination** ("How four-eyes works", "Running a worker"), never "click here" or a bare "Learn more" (WCAG 2.4.4). It opens in a new tab — the user is mid-task and keeps their page —, says so to assistive tech ("opens in a new tab") and carries the `ExternalLink` glyph (12 px, `aria-hidden`).
  - **Targets** live in one registry, `lib/docs.ts` (topic → guide page + anchor), checked by a unit test against the headings of `docs/guide/`: renaming a heading fails the front tests, not the user. Links point to the user guide only — never to SPECS, DESIGN or the other decision documents (§ "What changed", row 8).
  - Global entries: **Documentation** in the user menu and in ⌘K (Actions); the first-login walkthrough's last step points to it.
- **Render failures** stay local (`ui/ErrorBoundary`): a component that throws (an unexpected payload shape, a missing tier) is replaced by a `failed` banner — "<What> failed to display." + the error message + **Retry** — instead of blanking the app. One boundary around the routes (the shell stays usable; navigating resets it), and one per panel on the run page (phase rail, plan, checks, logs — reset on another run) and the graph page (canvas or list, node drawer).
- **Loading**: skeletons faithful to the final shape for tables, the matrix and the run page; spinners only for one-off actions.
- **Time**: relative under 24 h ("12m ago"), absolute local ISO (`2026-10-10 20:06`) beyond, the other form on hover, in Sans with `tabular-nums`; dense cells use the short age (`4d`). No locale date formats (`10/10/2026, 8:12 PM`).
- **Responsive**: desktop-first; polished mobile for **the overview's attention zone, reading a run and its logs, and confirming/discarding**. Other screens must not scroll horizontally below 768 px but may simplify.

---

## 8. Implementation

- **Stack** (CLAUDE §3): React 19, Vite 7, strict TypeScript, TanStack Query, Tailwind v4 with the tokens of §3 exposed as theme colours, react-router 7.
- **Dependencies added in the redesign** (agreed): Radix primitives (Dialog, Popover, DropdownMenu, Tooltip, Tabs), wrapped and fully re-skinned in `src/ui/` **the shadcn/ui way** — owned code, Tailwind utilities on the tokens, a small `cn()` helper — but written by hand, not generated by the shadcn CLI (no `components.json`, no `class-variance-authority` / `tailwind-merge`); scrolling stays native (no ScrollArea); `cmdk` (⌘K); `react-virtuoso` (the log viewer); `anser` (ANSI); `@fontsource/ibm-plex-sans`, `@fontsource/jetbrains-mono` (self-hosted fonts, weights in §3.3). Tooling: `eslint` (flat config) + `typescript-eslint` + `eslint-plugin-react-hooks` + `eslint-plugin-jsx-a11y`, `prettier`. Already present: `@xyflow/react` + `dagre`, `lucide-react`, Ladle.
- **Tokens**: `styles/tokens.css` defines the variables of §3 for `[data-theme="dark"]` and `[data-theme="light"]`; `index.css` maps them into Tailwind under distinct utility names, since `@theme` re-emits its variables and a same-name alias would be a cycle (`bg-base`/`surface`/`raised`/`sunken`, `border-line`, `border-control`, `bg-scrim`, `text-primary`, `text-muted` = text-secondary, `ring`, `logo`, `text-onfill`, `text-st-<state>`, `text-mocked`, `bg-tint-<state>`, `text-df-<action>`…), plus the type scale (`text-eyebrow` … `text-display`) and radii (`rounded-base`, `rounded-badge`). **Components use Tailwind utilities only**: no `style={{…}}` except for computed geometry (virtualized heights, graph positions). Enforced by a lint rule (`no-restricted-syntax` on colour properties inside `style` attributes, plus `no-restricted-globals` / `no-restricted-properties` on `localStorage` / `sessionStorage`) and by `pnpm check:invariants` in CI (`front/scripts/check-invariants.mjs`: no browser storage, no hex / `rgb()` / `hsl()` literal outside `tokens.css`, no `text-base` — a colour here, not a size).
- **Theme**: follows `prefers-color-scheme`; the user menu toggle, Settings → Preferences or ⌘K overrides it **in memory** (lost on reload) — persistence needs a profile field (AUDIT A8). `<html data-theme>` is set before first paint by an inline script that reads only `matchMedia`.
- **Folder structure**:
  - `src/ui/` — re-skinned primitives: Button (`primary`, `secondary`, `ghost`, `decision`, `danger`; sizes `sm`, `md`, `touch`), Input, NativeSelect, Checkbox, Field, Tabs, Table (`Th`, `Td`), Badge, Banner (`info`, `decision`, `failed`, `mock`), Kbd, Skeleton, EmptyState, CopyButton, RelativeTime, Sha, and since v2.1 the page structure `PageHeader`, `Section` and the neutral `Pill` (`primitives.tsx`); Dialog, Sheet, Popover, Menu (DropdownMenu), Tooltip (`overlays.tsx`); ConfirmPopover, TypeNameDialog; OneTimeSecret (a credential the API returns once: read-only field, copy, "you won't see it again"), ProblemBanner (an API refusal: detail, and a 422's fields at fault), HelpLink (a link into the user guide, §7 Help), ErrorBoundary / RouteErrorBoundary (§7 render failures); `cn`, `useMediaQuery`. No IconButton or Switch primitive (icon-only tools are `Button`s with an `aria-label`); ⌘K uses `cmdk` directly in `app/CommandPalette.tsx`.
  - `src/identity/` — the identity components, each with a Ladle story (below), plus `TypeToConfirm` and the shared story fixtures.
  - `src/app/` — the shell: routes and nav (`AppShell`, `nav.ts`), space context, ⌘K, keyboard map, theme, live-region announcer, notification bell, login, walkthrough, brand.
  - `src/features/<domain>/` — `overview`, `runs`, `environments`, `stacks`, `graph`, `queue`, `workers`, `audit`, `variableSets`, `settings`, `rollouts` (rollouts and the clone dialog), `github` (connect, import, the pages GitHub returns to), `data` (`useSpaceEnvs`, the space-wide env summaries shared by the overview, the graph, the run page and the nav badge): page components, their queries and local components. Split a page when a section can live on its own; data hooks live next to it (`useRunPage`, `useSpaceEnvs`).
  - `src/components/` — configuration panels kept from v1 (variables, hooks, notifications, secret sources, cloud, dependencies, promote, command, stack general) and their small `ui.tsx` kit (`DeleteButton`, `ItemTile`, `LabelsEditor`…), restyled onto the tokens.
  - `src/lib/` — pure, unit-tested logic: `envSummary` (§2.3), `runOutcome` (§3.2), `phases` (§2.2), `permissions` (§5.2 reasons), `planParse` (§5.2), `logModel` (§5.3 ordering/sections/first error), `cascade` (BFS over graph edges), `runErrors` (a run's `error` in words), `ids` (short IDs), `docs` (help link targets, §7), `time`.
  - `src/api/` — client, resources, types (aligned with the API's `RunOut`: `commit_author`, `claimed_at`, `confirmed_at`, `worker_id`, `command`), `stream.ts` hub.
- **Identity components** (contract = Ladle story covering every state, both themes — `.ladle/components.tsx` renders every story in the dark and the light theme side by side —, and the mocked modifier). A story the contract asks for and that does not exist is marked **[not built yet]**:

| Component | Props (essential) | Story must show |
|---|---|---|
| `PhaseRail` | `segments` (from `phases.buildSegments(run, durations, confirmer)`), `variant: vertical \| horizontal \| mini`, `onSelect?`, `selected?`, `label?` (mini) | every run state, each failed segment, failed during apply, no changes, auto-confirmed, proposed, command, mocked |
| `StateBadge` | `state`, `outcome?`, `counts?`, `failedAt?`, `decision?: needsYou \| waiting`, `compact?` — `RunStateBadge` derives them from a `run`; modifiers are a separate `ModifierChips` | all states, all outcomes, needs you vs waiting, every modifier, stacked modifiers |
| `EnvCell` | `summary` (from `envSummary`), `needsYou?`, `selected?`, `downstream?: will_plan \| plans_if_outputs_change`, `title?`, `unknown?` | each primary state, each modifier (fallback **[not built yet]**), empty env, PR active, selected, downstream-highlighted, 390 px |
| `RunActionBar` | `run`, `env`, `rights` (from `permissions.runRights`), `me`, `whoMayConfirm`, `triggerer?`, `confirmer?`, `cascade`, `destroyed`, `replaced`, `pending?`, `error?` + `errorAction?`, `stackName?`, `endedBy?`, `origin?`, `triggered?`, `instanceCaveat?`, `queuedFor?`, `planUnavailable?`, `staleNote?`, `replanHint?`, handlers (`onAskReview?` included), `prevDecision?` / `nextDecision?` | needs you, waiting on someone (each reason), four-eyes self-triggered, destroy without right, mocked, fallback, stale **[not built yet]**, finished applied, failed during apply, loading, API refusal |
| `PlanDiff` | `lines` (the plan log section; `changes` **[with A1]**), `counts`, `query` + `onQueryChange`, `resourceAction?`, `renderAfterResource?`, `searchId?`, `emptyHint?` | create/update/delete/replace/read/moved, tag-only, long plan (500 resources), unparsed fallback, sensitive values, search |
| `LogViewer` | `chunks`, `live`, `failedHooks?`, `initialLine?`, `onLineLink?`, `lineAction?`, `renderAfterLine?`, `errorLine?`, `revealKey?`, `revealPage?`, `searchId?`, `loading?` | live following, sections with a failed hook, first error, targeted line, ANSI palette, streaming apply, 20 000 lines, empty; paused with new lines, search, timestamps **[not built yet]** |
| `ProvenanceBadge` | `provenance` | every kind, mock, fallback, override, withheld; `shadowed` **[not built yet]** |
| `TypeToConfirm` | `name`, `verb`, `because[]`, `counts`, `destroyed[]`, `replaced[]`, `cascade[]`, `pending?`, `planUnavailable?`, `staleNote?`, `error?`, `onConfirm`, `onCancel` | four-eyes apply, destroy, long destroy list, stale plan, plan unavailable, refused; mobile sheet **[not built yet]** |

- **Graphs**: react-flow + dagre, loaded only on `/graph` (route-level code splitting and the `graph` chunk are kept from v1). Initial JS budget: ≤ 250 KB gz.
- **Tests**: vitest for `src/lib/*` (envSummary, runOutcome, phases, permissions, planParse, logModel, cascade, contrast ratios from `tokens.css`) and for identity components; Playwright happy path: today dev login → overview, at desktop width; the extension (attention zone lists a decision → run page → confirm with typed name → applied outcome, at 1440 and 390 px) is **[not built yet]**. `pnpm check:invariants` runs in CI with them. `pnpm lint`, `pnpm typecheck`, `pnpm test` must pass (DEV / CLAUDE §6).

---

## 9. What we forbid ourselves (reminder)

- Drop shadows, gradients, glassmorphism, decorative illustrations, emojis in the UI. The one allowed gradient is functional: the fade at the edge of a scrolling strip that says there is more (`ScrollFade`).
- Summarising an environment by its latest run of any type (§2.3).
- An enabled action that the client already knows the API will refuse; a disabled action without its reason in visible text.
- State colours used for anything other than state; violet anywhere but the logo, focus and selection; amber outside "a human decision is pending" (decision, `unconfirmed`, plan-stage `warn`, Fallback) — e.g. for drift, diff updates, log severity or telemetry.
- An icon alone on a destructive action; confirmation without typing the name for deletions, for any apply on a four-eyes env or any `destroy` apply, and for turning a safety switch off (§5.7).
- Hiding, collapsing or filtering out a resource destruction or replacement in a plan.
- Revealing a sensitive value, anywhere, in any form.
- A help link instead of an explanation ("Learn more" as the whole refusal), a link into the decision documents, or a help centre inside the SPA.
- Toasts for background events; unsolicited animations beyond the rail's pulse; moving the user's focus on a real-time event.
- Inline colour styles, hard-coded colours, browser storage.
- A path, URL, identifier, ID or code (SHA, address, key, log line) in the UI font — or anything else, such as a name, an email, a status or a time, in mono.
