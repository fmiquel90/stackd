# UX review — Stackd front after v2.1 (2026-12-13)

> **Status (2026-12-13): fixed.** All five passes are implemented (commits `bf4f926` → `54f17ec`).
> Decisions are recorded in DESIGN.md "UX review fixes (2026-12)", backend contracts in SPECS.
> Still open, by design or for want of an API:
> - the run page does not list who may approve (no role on `/users/mentionable`);
> - the new-stack repository check runs after creation (no pre-creation check endpoint);
> - deleted audit targets have no label;
> - Google sign-in returns to `/` rather than to the URL where the session expired;
> - the unsaved-changes guard cannot catch the browser back button (no data router);
> - the time spent waiting for a decision is estimated, since no plan-finished timestamp exists.

Hands-on review of the running product, not of the code: real OpenTofu runs on the dev stack,
driven as the three dev personas (`admin`, `alice` approver, `bob` writer) with Playwright. Three
independent passes, each consolidated and the serious findings re-checked against the UI or the
code:

- **A — decision workflow**: Overview → run → plan reading → confirm / discard / cancel, four-eyes,
  stale plans, mocks, failed checks, cascades, notifications, palette, real time.
- **B — configuration & administration**: zero to first apply, dependencies, variable sets,
  clones/rollouts, stack & env settings, OIDC, tiers, users, service accounts, workers, audit,
  deletions.
- **C — accessibility, keyboard, responsive, system states**: axe in both themes, keyboard-only
  paths, 390 → 1920 px, loading / empty / error / offline / expired states (simulated with
  request interception), live updates, 200 % zoom.

Evidence: `ux-review/NN-*.png` (referenced as **[NN]**). Severity: **Blocker** (wrong decision or
lost trust likely), **Major** (task failure or real risk), **Minor** (friction), **Polish**.

---

## 1. The ten things to fix first

| # | Sev. | Finding | Where |
|---|---|---|---|
| 1 | Blocker | **API failures render as truths.** A 403/5xx on env runs makes every cell "Never run" and empties *Needs you* (badge included); a failed `/stacks` shows "No stack yet — New stack"; a failed spaces call shows "No space named demo"; a failed log fetch shows "No plan output for this run" on an **unconfirmed** run — approving without seeing the resource list. **[08] [09]** | Overview, env, settings, audit, queue, run Plan/Logs |
| 2 | Blocker | **A cascade plan silently waits forever behind a mocked plan that can never be applied.** After alice applies network/prod, the new app/prod plan stays *Queued* ("waiting for the environment and a worker" — the worker is idle); Overview still shows only the old mocked run; nothing links the blocker; only the Queue page names it. Discarding the mocked run unblocks it in 1 s, but nothing says so. **[01]** | Run page, Overview, confirm popover |
| 3 | Major | **Run page stuck on a skeleton for any error other than 404/403** (503, network, malformed id); same on stack, graph, rollouts. **[10]** | `RunPage.tsx` ~L159–169, other pages |
| 4 | Major | **Discard / Cancel are one click or one key (`d`, `x`), no confirm, no undo**, even on someone else's protected four-eyes prod plan; afterwards the page does not say who discarded it. **[03]** | `RunActionBar.tsx` |
| 5 | Major | **Tier changes bypass the safety friction.** Moving prod to tier `dev` (drops four-eyes, widens who can apply) saves silently, while unticking *Protected* asks for the typed name. "Add environment" named `prod` defaults to tier `dev`. Turning *Managed state* off on an env that has state also saves silently. **[15] [18]** | `EnvSettings.tsx` `weakenings()`, add-env dialog |
| 6 | Major | **Phone run page: the docked action bar covers the bottom navigation** (Overview / Queue / Menu untappable; focus lands on hidden links); on finished runs an empty 25 px strip still catches taps. **[11]** | `RunActionBar.tsx` ~L292, `AppShell.tsx` BottomBar |
| 7 | Major | **A failed check hides its cause.** Banner and Checks table say `exit 1`; the real message (`missing tag owner`) is only deep in the logs; *Jump to first error* / `e` / deep links do not bring the line into view; nothing links the hook's definition; *Plan again* re-runs the same commit. **[04] [05]** | Run page, CheckList, LogViewer |
| 8 | Major | **Refusals are hidden or generic.** A refused confirm shows its banner *behind* the still-open popover/sheet; 422s show "Request payload failed validation." / "The API refused…" with no field named (the client already parses `errors[]`; `ProblemBanner` exists but is used in 7 files); adding a notification target with an http URL shows **nothing**. **[12] [14] [16]** | TypeToConfirm, ~15 forms, `NotificationsPanel.tsx` |
| 9 | Major | **Env *Inputs* ("what the next run injects") is wrong**: dependency outputs and mocks are absent, so it shows an env value the run will not use; stale after editing a variable until reload. The copy "the environment's own values always win" is misleading: dependency outputs are added at claim time, after resolution (SPECS §3.4), and won over the env value in the review. | `EnvInputs.tsx`, variable-set copy |
| 10 | Major | **Notifications keep resolved decisions** ("Awaiting your decision" on runs already applied or discarded, link opens a finished run); opening the bell marks all read; every plan on unmanaged-state envs adds a "changed outside Stackd" item. **[06]** | `NotificationBell.tsx` |

---

## 2. Findings by theme

### 2.1 Telling the truth when something fails (C)

- **Blocker** — false empty / not-found states on any query error (see #1). Rule to adopt: *never
  render an empty state while the query is in error*; a cell that failed to load is "unknown",
  not "never run"; the Overview shows "N environments could not be loaded · Retry".
- **Blocker** — the Plan tab of an unconfirmed run must say "Plan unavailable — Retry" when its
  source cannot be loaded, and the confirm friction must repeat it.
- **Major** — skeleton forever (see #3); Queue flips error ↔ skeleton on its 3 s poll.
- **Minor** — 401 drops to login with no "session expired" line (it does return to the URL
  afterwards — good); offline navigation shows "Failed to fetch dynamically imported module …";
  raw "Failed to fetch" elsewhere; no `navigator.onLine` handling.
- **Minor** — stack/env/graph/rollouts skeletons have no sr-only "Loading…" / `aria-busy`.
- **Minor** — `/s/nosuch` shows "Not found" *and* the default space's overview.

### 2.2 The decision workflow (A)

- **Blocker** — cascade stuck behind a mocked plan (see #2). Fix: when real upstream output
  arrives, supersede an unconfirmed mocked run automatically, or banner it ("A real-input plan
  94dc5b8b waits behind this run — Discard to let it run"); same line in the Overview *Blocked*
  row and on the queued run with a link; drop "and a worker" when a worker is idle; warn in the
  confirm popover's downstream preview.
- **Major** — Discard/Cancel friction (see #4): confirm popover or 5 s undo on protected /
  four-eyes envs and on runs you did not trigger; shortcuts become Shift+D / Shift+X; terminal
  headline "Discarded by alice".
- **Major** — type-to-confirm asks for `env.name` (`prod`), identical for every stack's prod:
  it proves nothing about *which* prod. Ask for `stack/env`. The popover omits the stale-plan
  caveat ("applies c9ce7f8, the branch is 1 commit ahead") — the most important line for a prod
  apply. **[02]** *(spec-level: DESIGN §5.2)*
- **Major** — failed check (see #7): store the tail of the hook's stdout as the check output and
  show it in the banner and the table; "Defined in demo-app/staging settings · Edit hook";
  explain that *Plan again* replans the same commit; make the jump scroll the page (or give the
  log viewer a viewport-bounded height); fix `e`.
- **Major** — silent defaults: a dependency that passes no output let the plan use the module
  default; Inputs and the Dependencies tab show no warning. Flag "passes no outputs".
- **Major** — Overview filter drops keystrokes when typing fast (`set()` builds from a stale
  `params` closure, input controlled by the URL — `OverviewPage.tsx` ~L62). Local state +
  debounced URL write, or functional `setParams`.
- **Minor** — mock copy is jargon and repeated 3× ("allow_mock_apply is off"); say what a mock
  is ("a placeholder for `network_name` because demo-network/prod had never been applied"),
  show the upstream's status and the way out ("Discard and re-plan"). Terminal runs still say
  "someone else must confirm". **[07]**
- **Minor** — bob is told he cannot act but not who can: dedupe the reasons run-on, list eligible
  approvers, add "Ask for review" (@mention).
- **Minor** — durations count human wait ("took 2h 37m" for a 1 s apply); queued runs show
  "Started 49s ago". Split *waited* from *ran*; "Queued 49s ago".
- **Minor** — finished runs keep the conditional "can trigger X if outputs change" instead of
  linking the run they *did* trigger; dependency runs say "via dependency" without the upstream
  run; "triggered by dependency · you can confirm" should say "caused by your apply of
  demo-network/prod" (allowed by SPECS, but say it).
- **Minor** — plan search ignores values and outputs, shows two counters, does not expand the
  match, `/` does not focus it; failed-at-check run labels its tab "Plan —" while showing a plan.
- **Minor** — comments: resource composer opens at the top of the pane, not at the row; plan
  threads are a count badge while log threads are inline; anchors don't link back; "⌘↵" shown on
  Linux.
- **Minor** — log viewer opens mid-scroll (hides "Init & plan" header), timestamps glued to text,
  search underlines the whole line instead of the term.
- **Minor** — palette has no *Needs you* group, no run-id search, no actions, no state on env
  results.
- **Minor** — raw failure codes reach users: `missing_upstream_output:demo-network/dev:network_nam`
  (truncated) in the attention row and the run. **[17]**

### 2.3 Safety friction must be proportional (B)

- **Major** — tier downgrade and managed-state-off unguarded (see #5). Treat "moves to a tier that
  drops four-eyes or widens who may apply" as a weakening; managed state off needs the typed name
  plus "the state stays in Stackd; the next init uses the repo backend".
- **Major** — environment labels mean two things (variable-set selection **and** worker routing):
  a label added in "New environment from…" stranded the rollout ("no online worker can take
  it"); the review step did not warn; the field only says "matched by variable-set selectors";
  pool labels — the documented prod security boundary — cannot be set in the UI.
- **Minor** — delete env/stack dialogs don't say cloud resources are **not** destroyed, nor how
  many envs/states go; with an active run the refusal comes *after* typing the name; no
  confirmation after deletion.
- **Minor** — staged Users/Members edits are lost silently when switching section (no
  unsaved-changes guard).
- **Minor** — three overlapping four-eyes controls (tier, *Protected*, *Second pair of eyes*):
  the checkbox stays unticked while four-eyes is in force — show the effective value and its
  source.

### 2.4 Configuration, validation and onboarding (B)

- **Major** — no validation at creation, failures at run time: stack names with spaces end up in
  URLs; repo URL "not a url" accepted and the stack created before the check (the failure dialog
  only offers "Open … — add environments"); variable `bad name!` injected as `TF_VAR_bad name!`;
  dependency output is free text (a typo fails the run with a raw code and "No logs for this
  run"). Validate names; make the output a dropdown of the upstream's real outputs; use Discover
  inputs to flag undeclared variables.
- **Major** — worker onboarding: the pool token is shown once with no start command, variable
  names or compose snippet; no rotate; no labels. **[19]**
- **Major** — audit cannot answer "who confirmed on prod": `run.confirmed` targets runs, so
  *target = environment* finds nothing; `environment.updated` lists every field as changed;
  `environment.cloned` prints `[object Object]`; targets as raw ids ("pool bd01e920"); CSV has
  only UUIDs; timestamps without a time zone. **[20]**
- **Minor** — first run: a new env shows only "No run of this kind yet" — no pointer to Inputs /
  Discover inputs / Plan; after the first apply nothing suggests promoting.
- **Minor** — placeholders look like values ("envs/prod.tfvars", "prod.config" on a dev env,
  "prod-aws", "github-actions").
- **Minor** — env settings: Danger zone mid-page above Hooks/Notifications/OIDC; one long page
  while stack settings has a sub-nav; env Hooks says "No platform hook yet" while a stack hook
  applies.
- **Minor** — OIDC setup panel (trust policies, STS test) is excellent but collapsed and only
  shown after saving; Save gives no confirmation.
- **Minor** — variable set "Auto-attach · whole space · 0 attachments" contradicts itself;
  attachment priority not shown; developer wording ("The API refuses while…").
- **Minor** — Members looks identical to Users: nothing says whether a value is a space
  override or inherited; a service account is offered "approver".
- **Minor** — the matrix uses global env-name columns: one `ux-staging` env adds a column of "—"
  to every stack.
- **Minor** — Health "Recent warnings 240" is mostly noise (long-poll claims and the expected
  refresh 401 logged as WARNING); worker diagnostics print a raw Python error.
- **Minor** — Settings → Users: "May destroy" and "Disabled" sit under the **"Allowed tiers"**
  heading — they are not tiers.
- **Polish** — the *Sensitive* badge uses the mock magenta (`VariablesEditor.tsx:101`), a hue
  reserved for mocked values; graph edge "0 refs" for a dependency that passes nothing reads as
  an error, not as information.

### 2.5 Phone (C, A)

- **Major** — action bar over the bottom nav (see #6). Render it only with buttons, place it
  above the bottom bar (`bottom: 56px`, DESIGN §4), pad the content.
- **Minor** — horizontal rail metadata overlaps ("<1s · +1 ~0 −0" over "alice@dev.local");
  5-segment rail clips "Apply" **[13]**; log search shrinks to ~50 px; tab rows cut
  "Discussion"/"State" with no scroll cue; graph canvas unreadable — default to List below 768 px.
- **Minor** — touch targets under the 44 px DESIGN §7 target on the on-call path: copy SHA 24,
  Details 22 high, rail buttons 22 high, bell 32, log-line comment 17.

### 2.6 Accessibility and focus (C)

- axe: **no contrast or label violations in either theme** (amber pill, Pills, muted text,
  disabled controls all pass); underline-less table links are standalone cell links, low 1.4.1
  risk. Skip link, landmarks, one h1 per page, visible focus — all good.
- **Major** — live regions: the run headline (polite) contains a relative time and is
  re-announced every minute; the Overview's live changes (attention count, new decisions) are
  never announced (`useAnnounce` is only used by the run page).
- **Major** — focus lost: closing the palette or the `?` help with Esc sends focus to `<body>`
  (controlled dialogs without a Trigger); back from a run, focus and matrix position are lost
  although `?sel=` is in the URL.
- **Minor** — matrix `s` opens the downstream preview below the fold without scrolling, Esc does
  not close it.
- **Polish** — "Search ⌘K" is named "Open the command palette" (voice control "click Search"
  fails); disabled Confirm not reachable by Tab (consider `aria-disabled`); all sizes in px
  ignore the browser font-size setting (200 % zoom is fine); run h1 reads "prodrun a638484c".

---

## 3. What works — keep it

- *Needs you* first, one-line reasons ("you can confirm", "check … failed at after_plan"), amber
  edge, nav badge.
- Run headline + context line; the outcome headline ("Applied +1 ~0 −0 — confirmed by alice").
- Stale banner honesty ("Confirming still applies exactly c9ce7f8") with *Re-plan on head*.
- Every disabled action carries its reason; confirm popover lists why friction applies, the
  counts and the downstream envs; Confirm disabled until the name matches.
- Real time: queued → applying → applied in ~1 s with no reload, no focus or scroll theft.
- Keyboard: matrix grid (h/j/k/l, Enter, `r`, `s`), `[`/`]` decisions, `1`–`5` tabs, `g` chords,
  `?`, palette; type-to-confirm traps and returns focus.
- Repository check right after stack creation; Discover inputs; per-input provenance on runs;
  clone review with "Left to fill in"; rollout "Why it waits"; OIDC trust policies + STS test;
  typed confirmation for the right switches; staged Users save with summary; one-time tokens;
  before/after values in the audit for user changes.
- Layout holds from 390 to 1920 px and at 200 % zoom; a 60-resource plan stays readable with
  destroys first.

---

## 4. Questions for the specs (not decided here)

1. **Type-to-confirm target** — DESIGN §5.2 says the env name; this review recommends
   `stack/env`.
2. **Discard/Cancel friction** — DESIGN keeps friction for Confirm only; this review recommends
   friction (or undo) on protected/four-eyes envs and on others' runs.
3. **Precedence wording** — SPECS §3.4 says env variables "always win" *within resolution*, and
   adds dependency outputs and mocks at claim time, outside it; it does not say which wins when a
   dependency output and an env variable share a name. The implementation lets the dependency
   win (observed). Decide, write it down, and show the effective order in Inputs.
4. **Mocked run superseded by a real-input plan** — automatic, or explicit with a banner?
5. **Labels** — split "variable-set selector labels" from "worker routing labels", or keep one
   set and warn?

## 5. Suggested order

1. **Trust pass (blockers):** error ≠ empty everywhere, plan-unavailable guard, skeleton → error
   with Retry, cascade-behind-mock signalling, phone action bar.
2. **Safety pass:** tier/managed-state weakenings, Discard/Cancel friction, type `stack/env`,
   stale line in the popover, refusal shown inside the confirm, 422 field errors everywhere.
3. **Clarity pass:** failed-check output + hook link, Inputs truth (dependencies, mocks),
   notifications lifecycle, mock copy, raw codes → sentences, durations, audit targets & filters.
4. **Onboarding & admin:** validation at creation, dependency output dropdown, worker start
   command + labels + rotate, first-run guidance, env settings sub-nav, Members provenance.
5. **Polish:** phone rail/tabs/targets, focus restore, live announcements, palette *Needs you*,
   plan search, log viewer details.
