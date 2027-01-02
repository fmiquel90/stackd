# TESTING.md — how Stackd is tested

> The test suite **is** the functional contract. This document explains the testing philosophy,
> how to run everything, and what each test file covers. It complements `DEV.md` (environment) and
> `SPECS.md` (the behaviour being verified). If a test and this doc disagree, the test wins —
> update the doc.

---

## 1. Philosophy

- **Real Postgres, never a DB mock** (CLAUDE §5). Unit/integration tests run against a real
  PostgreSQL 18 spun up with [testcontainers](https://testcontainers.com/); migrations are applied
  with Alembic before the suite. This catches what an in-memory fake never would: the
  `one_active_run_per_env` partial unique index, `FOR UPDATE … SKIP LOCKED`, `LISTEN/NOTIFY`,
  `uuidv7()`, JSONB `<@` containment, cascade FKs.
- **Real AWS surfaces are mocked with [moto](https://docs.getmoto.org/)** (S3 for the state
  backend, the saved plans and the archived logs, STS for `AssumeRoleWithWebIdentity`, KMS for the
  OIDC signing key). Everything else is real.
- **Three rings of confidence:**
  1. **Unit** — pure logic with no I/O (e.g. `can_apply`, the masker, plan-summary parsing).
  2. **Integration** — the API exercised over HTTP via an in-process ASGI client against the real
     DB; a *simulated* worker drives runs by POSTing worker events.
  3. **End-to-end** — the **live** compose stack with a **real** worker container executing
     OpenTofu, driven over HTTP. This is the non-regression contract (DEV §7).
- **No state change outside `transition()`** and **audit in the same transaction** are not just
  runtime invariants — they're asserted (`test_ws_notify`, `test_audit`, every confirm/cascade test).

---

## 2. Running the tests

All commands go through the [Taskfile](https://github.com/fmiquel90/stackd/blob/main/Taskfile.yml):

```bash
task test     # API unit + integration (testcontainers) + front vitest
task e2e      # live end-to-end scenario (brings up the stack, seeds, runs api/e2e)
task lint     # ruff check + ruff format --check (api)
```

Under the hood:

| Task | Command | Needs |
|---|---|---|
| `task test` | `cd api && uv run pytest` on the host, in a clean env (testcontainers needs the Docker socket, which the `api` container lacks; the Taskfile's `.env` dotenv carries the dev stack's settings), then `pnpm test` (`vitest run`) in a throwaway `front` container (`docker compose run --rm --no-deps`: `front/node_modules` holds the container's Linux binaries) | Docker, `uv` on the host; no running stack |
| `task e2e` | `docker compose exec -T api uv run pytest e2e -v` (deps: `dev`) | full stack **+ a live worker** + the provisioned dev S3 |

`task test` does **not** run the worker suite. Run it directly — it needs no DB and no stack (the
docker-runner tests also want a Docker daemon and their images, §3, and skip without them):

```bash
cd worker && uv run pytest
```

Run an API subset inside the api container:

```bash
docker compose -f deploy/docker-compose.dev.yml exec -T api uv run pytest tests/test_runs.py -v
docker compose -f deploy/docker-compose.dev.yml exec -T api uv run pytest tests/test_notifications.py::test_dispatcher_delivers_to_matching_targets
```

The Terraform modules (`deploy/terraform/*/tests/*.tftest.hcl`) are tested with a mocked AWS provider:
no account, no Docker. From a module's directory (`terraform` works too):

```bash
cd deploy/terraform/aws-ec2-workers && tofu init -backend=false && tofu test
```

CI (`.github/workflows/ci.yml`) runs pre-commit and the version check; ruff (check + format), pytest
and mypy (allowed to fail for now) for the API; ruff (check + format) and pytest for the worker,
after pulling `alpine:3.20` and building the tofu test image for the docker-runner tests (the
isolated runner's root tests in a `sudo` step); eslint, prettier, the invariants check (no browser
storage, no hard-coded colour), typecheck, vitest and build for the front. The `images` job builds
every production image and checks a few of them (no dev login in the API, the guide served by the
front, tofu in the Fargate worker, the MicroVM hooks answering). The `terraform-ondemand-module` job
runs `fmt -check`, `validate` and `test` on the three Terraform modules, with OpenTofu and with
Terraform.

`e2e.yml` runs the live scenario on every pull request and on `main`. `release.yml` runs both again
on a release tag before publishing anything (DEV.md §10).

### pytest configuration (`api/pyproject.toml`)

```toml
[tool.pytest.ini_options]
asyncio_mode = "auto"                          # plain `async def test_*`, no decorator
asyncio_default_fixture_loop_scope = "session" # one event loop for the whole run …
asyncio_default_test_loop_scope = "session"    # … so the session-scoped engine isn't cross-loop
testpaths = ["tests"]                          # bare `pytest` only collects unit/integration
pythonpath = ["."]                             # make `app` importable from tests/ AND e2e/
```

`testpaths = ["tests"]` is why `api/e2e/` is **not** collected by `task test` — it lives outside
`tests/` so the testcontainers conftest never applies to it (the e2e wants the live DB, not a
throwaway one). `task e2e` points pytest at `e2e` explicitly.

---

## 3. Shared test infrastructure

### `api/tests/conftest.py` — the integration harness

| Fixture | Scope | What it does |
|---|---|---|
| `_database` | session | Starts a `postgres:18` testcontainer (asyncpg driver), sets `DATABASE_URL`, a JWT secret, a 32-byte encryption key, `STACKD_DEV_AUTH=true`, `STACKD_ALLOWED_DOMAINS`, an moto-friendly `AWS_REGION`, **disables the scheduler** (`STACKD_RUN_SCHEDULER=false`) so it can't fail runs mid-assertion, then runs `alembic upgrade head`. |
| `_seed` | session, autouse | Calls `app.seed.seed()` so the `default`/`demo` spaces and the tier catalog exist before any test. |
| `client` | function | An `httpx.AsyncClient` over `ASGITransport(app)` (in-process, no socket). **Deletes all `runs` before each test** so the global claim queue starts clean. Enters the app lifespan context. |

Tests that need the scheduler's tasks (worker loss, head polling, drift) call them directly.

### `api/tests/conftest_phase2.py` — run/worker helpers

| Helper | Purpose |
|---|---|
| `login(client, persona)` | Dev-login as `admin`/`alice`/`bob`; returns an `Authorization` header dict. |
| `make_stack(client, h, name)` | `POST /stacks`; returns the stack id. |
| `make_env(client, h, stack_id, name, tier, *, autodeploy, protected)` | `POST /stacks/{id}/environments`; returns the env id. |
| `register_worker(client, admin, pool_name, worker_name="w1")` | Creates a pool, registers a worker, returns the worker's auth header. |
| `event(client, wh, job_id, name, *, phase, result)` | `POST /worker/v1/jobs/{id}/events` — the lever that drives a run through phases from a *simulated* worker. |

### `api/e2e/conftest.py` — the live harness

| Fixture | Difference from the unit harness |
|---|---|
| `http` | Real `httpx.AsyncClient` over **HTTP** to `STACKD_E2E_BASE_URL` (default `http://localhost:8000`) — not ASGI. Talks to the running api container, which shares Postgres with the live worker. |
| `graph` | Builds a **throwaway copy** of the seeded demo graph through the public API, as admin, in the `demo` space (`e2e-<MMDDhhmmss>-<tag>-network` / `-app`: same repos, tiers, settings, variable-set attachments, dependency + mock). It reads the seed straight from the DB (the API hides mock values). Teardown ends what is still active, then deletes the copy if the scenario passed; otherwise it keeps it and names it in a warning. Every run starts from never-applied environments, so the scenario is re-runnable without `task reset` (DEV §7). |

### `worker/tests/` — the agent, without a DB

`conftest.py` holds one fixture, `fake_ssh`: a stand-in `ssh` first on the `PATH`, so a clone with a
deploy key needs no SSH server.

Worker tests import agent modules directly (`agent.main`, `agent.workspace`, `agent.runner`,
`agent.masking`, `agent.diagnostics`, `agent.docker_runner`, `agent.cancel`, `agent.tools`…) and
fake the API client where a job is driven end to end. No DB and no external network: the clone
tests run real `git` against local repositories (one dials a closed loopback port,
`test_hook_secrets.py` serves one over a loopback HTTP server). Hooks run for real (`sh -c`); tofu
is a stand-in script, except in the one test that runs the real OpenTofu when `tofu` is on the
`PATH` (skipped otherwise). The docker-runner tests (`test_docker_runner.py`, `test_docker_job.py`)
run real containers on the host's Docker daemon — `alpine:3.20` and the test image built from
`worker/tests/docker/tofu-test.Dockerfile` (`stackd-test/tofu:1.12.2`, DEV §5) — and are skipped
without them; the spec-only ones need no daemon. The isolated-runner tests that run commands as
other uids (`test_isolated_runner.py`) need root on Linux and are skipped otherwise; CI runs them in
a `sudo` step.

---

## 4. Test map (what each file covers)

One line per file. The test names are descriptive: `uv run pytest --collect-only -q` lists them
all. Counts in parentheses include parametrized cases and drift as tests are added — see §5.

### API — unit & integration (`api/tests/`)

| File | Covers |
|---|---|
| `test_auth.py` (10) | Dev-login personas; `/refresh` CSRF double-submit; refresh rotation and reuse detection past the grace window (the family is revoked); a reuse within the grace window (a second tab) gets an access token and no cookie, and concurrent refreshes mint one child (no revocation, no forked family); onboarding flag; unauthenticated `/me` → 401 problem+json; Google admission fails closed (no allowlist → nobody); a logout is audited with its actor. |
| `test_permissions.py` (9) | `can_apply` (pure): approver + tier set, writer refused, non-contiguous sets, empty set, custom tier, `can_destroy`; a space membership overrides the instance tiers, role and destroy right. |
| `test_space_overview.py` (3) | `GET /spaces/{id}/overview`: only the runs that decide an environment's state, newest first, with their relations and the environment as its own route returns it; members only, 404 for an unknown space; `GET /environments` scoped to the caller's spaces; the same number of queries whatever the size of the space. |
| `test_spaces.py` (11) | Per-space RBAC: `my_role` and a space admin managing members without an instance right; non-members blocked on env-scoped reads (state versions and lock included), `/graph` and space listing scoped to memberships, grant then revoke, create = instance admin, members listing = space admin, create in an unknown space → 404; a membership's `allowed_tiers` validated against the catalog and audited with the grant; a space writer with an instance `reader` role writes in that space (variables, trigger, cancel, discard) and nowhere else. |
| `test_tiers.py` (7) | Tier catalog: name charset (OIDC `sub` safety), `allowed_tiers` validated, deleting a tier strips grants and removes its variable-set attachments (audited), a tier in use can't be deleted; `repo_hooks_at_apply` reaches the claim only from a tier that allows it, off on the default catalog. |
| `test_users.py` (3) | User listing is admin-only; the `@mention` directory is readable by anyone; tier/destroy changes are audited. |
| `test_audit.py` (4) | Mutations land in `/audit`, filter by action, CSV export columns; export is admin-only; a changed webhook secret is named in the audit, never shown. |
| `test_runs.py` (14) | Run lifecycle; one active run per env under concurrency (`23505`); tier gate; four-eyes on a `requires_four_eyes` tier and on a `protected` env; autodeploy and `warn` forcing `unconfirmed`, and a destroy never autodeployed; confirm only from `unconfirmed`, discard too (no `queued → discarded` edge); `POST …/runs` takes only `tracked`/`destroy` (422); a late or duplicate `job_failed` on a run its worker no longer executes → 409 (no `unconfirmed`/`confirmed → failed` edge); mock block; repo token masked in the claim; the claim carries `cred_phase`. |
| `test_cancel_running.py` (6) | Stopping an executing run goes through the worker (a stop request); a worker can't cancel a run nobody asked to stop; a plan finishing after the request ends `canceled`, not confirmed; stopping an apply needs `can_apply` and ends `failed`; cancel before the claim and after the end. |
| `test_run_relations.py` (3) | Run relations on every run response (SPECS §3.5): the holder of the environment's slot and the run queued behind it point at each other; a stop carried out by the worker names who asked; triggered runs are listed on their parent. |
| `test_commit_pin.py` (7) | An unpinned run is pinned to the commit its plan checked out and the apply gets it; staleness then works for a manual run; a pinned SHA must match (`commit_mismatch` fails the run); a ref is re-pinned to its SHA; a malformed SHA → 400; the run shows the commit's message (bounded) and author. |
| `test_saved_plan.py` (12) | The plan is stored encrypted and served only to the run's apply job; it can't be replaced after the plan phase; a blob moved to another run's key doesn't decrypt; no saved plan → nothing served; proposed runs save none; destroy runs plan with `-destroy`; 64 MiB cap; deleted once the run is terminal, kept if that transition rolls back. An apply's `errored.tfstate` is stored encrypted, audited and kept once the run is terminal, accepted only from the run's worker while its apply executes. |
| `test_commands.py` (13) | Command runs: allowlist, read-only for writers, mutating needs `can_apply`, lifecycle + audit; mutating → `rw` token with the apply-window TTL, read-only → `ro` token with the 6 h TTL; the per-command option allowlist (`refresh -target=`, `state rm/mv -dry-run`, options stored first; `-json`/`-raw`/`-state`/`-chdir`/`-lock=false`/`-var*`… refused); `force-unlock` admin-only, one validated lock ID, 409 on managed state, apply credentials on an unmanaged backend. |
| `test_plan_options.py` (19) | Targeted / replace plans: address validation (422 problem+json), persistence + dedup on `RunOut`, `plan_options` in the `run.triggered` / `run.destroy_triggered` audit context, targeted destroy needs `can_destroy`, the claim carries the options to the plan job only (never the apply), no auto-confirm on an autodeploy env, refused on other run types. |
| `test_promote.py` (7) | Promotion pins the source's applied commit (audited) — its last apply, never a later PR plan, empty plan or targeted apply (a replace-only apply counts); needs an applied source; refuses cross-stack; distinct 404 for a missing source vs target; the source stays space-gated. |
| `test_deletion.py` (7) | Stack/env deletion refused (409) while a run is active, allowed once it is terminal; attachments, hooks and notification targets removed with their target (audited); an attach racing a deletion leaves no orphan (variable set, hook, notification target). |
| `test_variables_api.py` (13) | Layered resolution and provenance; sensitive values write-only, and un-flagging a secret needs a new value; attached set can't be deleted; selectors on stack/env labels; tier attachments; cross-space attach refused; a tier attachment stays in the set's space; input discovery; backend config file round trip; `protected` forces no autodeploy. |
| `test_name_validation.py` (3) | Name rules (SPECS §1, §3.1-§3.3): stack and environment names are slugs, variable names Terraform identifiers, else a 422 located at the field; a name older than the rule survives a whole-form save. |
| `test_tfvars.py` (4) | `hcl` variables routed to the generated `.auto.tfvars`, everything else to JSON. |
| `test_next_run_inputs.py` (2) | `GET /environments/{id}/resolved-variables` matches what the next claim injects: layers, dependency inputs, mocks, overridden entries `shadowed`; missing and sensitive upstream outputs flagged. |
| `test_var_files.py` (17) | An environment's repo var files (SPECS §3.4): order kept on create/PATCH, `null` clears, the change audited with the new list; 422 on an absolute path, a duplicate, an empty or over-long entry, a control character, more than 16, or a path leaving the repository from the stack's `project_root`; the claim carries them, managed state or not; export/import round trip (a change is an audited update, the boundary checked on import); a clone copies them. |
| `test_secret_sources.py` (12) | External secret references: live value masked, static fallback + apply gate (autodeploy stops such a plan at `unconfirmed`, even with `allow_fallback_apply`), `error` mode fails closed, break-glass override (needs apply right, only for a `break_glass` reference — else 422 —, wiped at the terminal state), source CRUD hides the bootstrap secret, in-use source can't be deleted, a fallback appearing at the apply claim is gated; a variable can't reference another space's source, and one written before that check fails the run closed. |
| `test_proposed_secrets.py` (3) | A proposed run's claim carries no secret — no sensitive variable of either kind, no external reference (not fetched), nothing in `mask_values` — only their names in the provenance, and keeps the plan role and the repo token; a tracked run and a drift run still get every secret. |
| `test_dependencies.py` (26) | Mocks (used, block apply, real value wins, missing → fail), anti-cycle, cascade (`on_output_change` compares with the downstream's last apply, not a plan-only run); `link-by-name` idempotent, skips hand-made and racing edges and in-request cycles; `/graph` hides edges outside the caller's spaces; multi-parent cascade (SPECS §9.2): a downstream waits for all its parents, direct or indirect, and is triggered once; a failed, discarded or canceled parent stops its branch and everything reachable; an empty plan releases a waiting downstream and is never the parent; `never` / `on_output_change` policies in a multi-parent graph; a skipped downstream stays skipped; a protected downstream stops at `unconfirmed`; the group status counts only the runs the caller can read; outputs that no longer exist are dropped, unless the agent could not read them. |
| `test_hooks.py` (2) | Platform hook CRUD, tagged `platform` in the claim; writer gate. |
| `test_check_results.py` (7) | Every check result is kept with its stage in `check_results.results`, the warn/fail ones in `checks`: a plan failing on a check records it with the ones before; an apply's checks add to the plan's; a job failing on no check records the checks it ran and audits a warning among them, in a plan and in an apply job; a job that ran no check leaves them alone; a run recorded before `results` existed keeps its checks. |
| `test_apply_stage_hooks.py` (6) | `before_apply`/`after_apply` checks are recorded and audited (`run.check_warned`); an apply without checks keeps the plan's; a failing `after_apply` hook records the outputs, clears the drift and cascades nothing; a failed apply records no outputs and leaves the drift. |
| `test_state_backend.py` (20) | HTTP state backend (moto S3): LOCK/POST/GET/UNLOCK and serial regression; a bucket the API creates gets versioning and default encryption (an S3 without them only warns); `ro` tokens can't write or unlock, `plan` tokens lock but can't write, proposed runs never lock; env scoping; TTL follows the credential phase; a terminal run's token can't write; UNLOCK and a locked POST need the holder's lock ID; a run's lock is released (audited) when the run ends — a lost plan at once, a lost apply only past the apply window — never another run's or a run-less holder's; import session (adopt, admin-only, managed state only); `GET …/state/lock` shows the holder run and tofu's lock info to any member, `null` once force-unlocked. |
| `test_oidc.py` (6) | Issuer metadata + JWKS; the plan token's `sub`; apply uses the apply role; the plan role test against moto STS; with a cloud integration a static AWS credential never reaches the job, without one it is passed as before. |
| `test_oidc_profiles.py` (26) | Named AWS profiles (SPECS §10.6): stored, returned sorted and audited by name, replaced whole by a `PUT`; a bad name (charset, length, `default`, section injection), a non-role or malformed ARN, a bad region, an unknown field or more than 50 profiles → 422, nothing written; the claim gives each profile the role of the credential phase (plan roles for a plan, apply roles for an apply). |
| `test_oidc_space_profiles.py` (24) | The AWS profiles of a space (SPECS §10.6): stored, replaced whole and audited by name, nothing written when nothing changes; the integration's rules (422); read by members only, written by an instance admin only; inherited at claim by an environment with no integration, never by another space's; the environment's wins by name; default roles both or neither, neither only next to a profile; without a default role the static credentials stay; the IAM documents for the tiers asked for; the test flags inherited profiles, whose refusal does not fail it; their token bounds no plan (§7.4) and covers the whole apply window; a save based on an outdated set refused (409), and a write made while another commits starts from its result; export/import merges by name, skipped for a space admin. |
| `test_oidc_state_profile.py` (4) | The state backend identity (SPECS §10.6): `state_profile` stored, returned and audited, cleared when omitted; one that is not a key of `profiles` → 422, nothing written; a `profile` in the env's inline backend config conflicts both ways (`PUT` of the integration, `PATCH` of the env → 422); the claim carries it for an unmanaged backend only. |
| `test_oidc_aws_setup.py` (7) | The AWS side of an integration (SPECS §10.3, moto STS): the test tries every plan role — default then each profile, the state one flagged, each in its own region (else the integration's, else the partition's) — reports a refused one with the STS error verbatim without stopping the others, always a 200, never assumes an apply role, admin only; the generated documents pin the env's tier and the role's phase in every trust policy, give one OIDC provider per (partition, account) including `aws-us-gov`, one trust policy per distinct role, the state profile's permission templates with placeholders and optional DynamoDB/KMS statements, and warn on a role in both phases, an http issuer, an unused state profile; readable by any member, 404 without an integration. |
| `test_oidc_kms.py` (16) | The issuer's signing key in KMS (moto): signs through `kms:Sign`, a key that can't sign is refused; rotation keeps the old key published until its tokens expired, a known key can be reactivated; a token that can't be signed fails the job closed; concurrent claims and JWKS fetches provision the key once, a losing race uses the winner's key; transient signing failures leave the run to retry after its claim backoff, permanent ones store a generic code only and discard what the payload staged. |
| `test_production_runner.py` (4) | A production API refuses a `local` worker, and an `isolated` one registered with a pool token, at registration and at claim; development accepts the `local` and `isolated` runners; production settings refuse dev-grade values (SPECS §7.4, §13). |
| `test_worker_tools.py` (4) | Tool-version matching; a stack's `tool_version` is validated; the claim skips a run the worker can't run; the queue reports no compatible worker. |
| `test_read_paths.py` (20) | Bounded read paths: the env run list pages newest first on `(created_at, id)` through `X-Next-Cursor`/`before` (ties included), default cap 200, `limit` bounds, a foreign or unknown cursor → 400, `view=summary` drops `check_results`/`variable_provenance`; the audit CSV export streams every row across server-side cursor batches; the last applied commit skips targeted, failed and proposed runs; `/metrics` counts live states every scrape and caches terminal ones; webhook repo matching in SQL equals the Python normalization; migration 0046 goes down and up; comment replies are indexed (0048). |
| `test_log_retention.py` (12) | Two-tier logs (moto S3): archived after the grace window then hot-purged (a batch of runs per transaction) and served from S3; an archived run with hot rows never reads S3; download from either tier, phases in run order even across midnight; `limit` on both tiers, the archive fetching only the phases the answer needs (a one-phase download too); a log phase that can't be an S3 key segment refused (422) at ingest; an archive failure leaves the run unarchived; refresh-token families purged once fully expired; the audit purge needs the distinct DB role, and deletes in audited batches. |
| `test_scheduler.py` (7) | The advisory lock survives a task's commit (dedicated connection); worker loss fails an executing run, waits the apply window for a mutating command, spares `unconfirmed`/`confirmed` runs; a failing or over-budget task is logged and counted without skipping the others; hung outbox dispatchers never delay the tick and are cancelled with it; shutdown awaits the scheduler, then the saved-plan purges, then disposes the engine. |
| `test_claim_resilience.py` (7) | The claim long-poll waits outside any transaction (no idle-in-transaction connection) and its `wait` is capped server-side; the job build holds no lock on the worker's row nor a key-share-blocking one on the env; an unexpected build error (an undecryptable sealed secret) fails the run closed (`reason: internal`) and the queue moves on; a transient one (KMS, the database) answers 503 and sets the run aside for a doubling backoff while the run behind it is claimed; the candidate query uses `ix_runs_claimable`; the API's connections carry the server-side timeouts. |
| `test_outbox.py` (9) | Outbox retry schedule: `Retry-After` (seconds, HTTP date), GitHub's rate-limit reset, exponential backoff with jitter up to the cap, the default budget spans over an hour, a later `Retry-After` wins (capped). |
| `test_run_reaping.py` (8) | Runs whose job no worker executes (SPECS §3.7, §7.1, §7.5): a run its live worker leaves out of 2 heartbeats is failed `job_not_running` (never on a fresh claim, nor after one beat), a listed run or an agent sending no job ids is spared, a job holding apply credentials waits the apply window; a stop answered `running_here: false` ends the run (not on a fresh claim); one run that cannot be failed doesn't hold back the others; an API/DB outage is not counted as worker silence (only the last outage is discounted); a command without result is delivered again, 3 times at most, then failed. |
| `test_queue.py` (7) | `/queue` entries carry their type and times; blocking reasons: a `confirmed` run is held for its plan worker only within the affinity window (never blocked by itself), a run behind it waits on `active_run`, a locked env reports `env_locked`, a run in its claim backoff reports `claim_backoff` with `claimable_after` / `claim_attempts` until it has passed; an apply's claim latency counts from its confirmation; a pool serves the runs of its own space only (claim and blocking reason); locking an environment holds its runs, and is audited. |
| `test_staleness.py` (11) | `stale` and `last_applied_sha` on the env API; head polling once per (repo, branch, credentials), surviving a failing repo, respecting the interval, bounded concurrency, never blocking the other scheduler tasks; refresh-head holds no transaction across git and is audited; a branch change resets the head. |
| `test_webhooks.py` (10) | Push updates the head and triggers; bad signature → 401; PR → proposed run; a branch-deletion push clears the head and triggers nothing; an env re-pointed meanwhile is skipped; a closed PR stops its executing proposed run through the worker (system stop request) and cancels its queued one; anti-replay: a repeated `X-GitHub-Delivery` within 5 min is a `200` no-op, processed again past the window, a missing id → 400 (a forged signature doesn't burn the id), old ids purged. |
| `test_trigger_paths.py` (28) | Stack `trigger_paths` (SPECS §3.1): the glob matcher's edge cases (`**` as a whole segment or inside one, `*`/`?` within a segment, character classes, an unclosed `[`, a folder pattern covering its content, dotfiles, case); `touches_stack` combining `project_root` and the globs, a rename's old path counting; validation and normalization (count, length, absolute, `..`/`.`/empty segment, backslash, control characters, trailing `/`, duplicates); the stack API validates, normalizes, clears on `null` and audits `stack.updated`; a push touching only a trigger path triggers the stack listing it and not its sibling (whose head still advances), an unrelated push triggers nothing, a rename out of the shared folder still triggers. |
| `test_vcs.py` (9) | GitHub post-back: owner/repo parsing, PR metadata persisted, PR close cancels proposed runs (not the same PR number in another repo), status + comment posted once for all the rows of a commit, with no DB transaction open, a bad secret fails only its PR (retried once due, dead-lettered at error level), a rate limit defers the report past its reset and a later row answers for it, resync; a plan that lacked secrets is marked in the status and the comment, without their names. |
| `test_pull_requests.py` (20) | Pull requests on a repository of several stacks (SPECS §18.3, §18.4), against a fake GitHub API: only the concerned stacks are planned (project root, trigger path, rename, second page; a list GitHub cuts, or refuses, plans them all), only the environments on the base branch; a new commit ends the previous one's runs, a late event does not; an outage delays the plans, then ends in an `error` status, and a PR closed meanwhile is not planned; one status and one comment for all environments, a failure never hidden by a later success, a success without comment when no stack is concerned, a deleted comment posted again, stacks with separate webhook secrets, a reopened PR, the comment's size limit. |
| `test_out_of_band_state.py` (8) | Out-of-band state changes (SPECS §19.7): `observe_state` handed only to reviewed jobs of an unmanaged env (not a PR plan, a read-only command, a managed env); the first check adopts the baseline, an apply's baseline moves it, a differing check flags the env (audit + approvers notified once, debounced), a full apply clears it, a targeted one keeps it; a lineage change or an emptied state is detected; malformed or stale observations refused; acknowledge needs `can_apply`; a backend change resets the baseline. |
| `test_drift.py` (10) | Drift runs enqueued only for envs with an applied commit, never next to a drift run still queued; status flips and approvers (by space membership) are notified once; an apply clears drift — not a targeted one (also on the after_apply-failure path), a replace-only one does; user runs are claimed first. |
| `test_repo_safety.py` (65) | Repo introspection: discovery reads only regular `.tf` files inside the clone (symlinks never escape), `project_root` containment, clone budget, cleanup off the event loop; the repo token percent-encoded in clone URLs and masked in every git error (both forms); git killed and reaped on timeout. |
| `test_env_clones.py` (16) | Environment clones (SPECS §21.2): settings, governance and dependency edges copied, never secrets; all or nothing; permissions (a space admin may not copy cloud integrations, an admin does; a shared upstream needs access to its space); dry run previews without rows or audit; null overrides rejected; integrity errors named; autodeploy forced off while something is left to fill or the env is protected; items shadowing a label set not copied; per-item copies audited; an edge from an uncloned stack and a tier change away from the reference flagged. |
| `test_rollouts.py` (29) | Environment rollouts (SPECS §21): the graph applied under one approval; the creator, as triggerer, gets `run_finished`/`run_failed` for member runs; a plan that changes, forgets or does anything beyond creates, or an env that already has infrastructure, waits for a human; a failure skips its branch and can be retried; an expired approval pauses (also from the scheduler) and a re-approval resumes, audited as such; approval needs apply rights on every member, four-eyes vs the creator where it applies; one active rollout per env, cancel (a confirmed unclaimed run too, a cancel during the gate wins); preview flags mock plans and members no worker can take; members never fall back to autodeploy; a member made protected or moved to another tier after approval is not auto-confirmed, an approver removed from the space loses the gate; the pinned commit per stack; lock order; the cascade leaves active members alone; an active member can't be deleted. |
| `test_bulk_plans.py` (5) | Bulk plans (SPECS §24): every outcome, "unchanged" only when proven; never applied even with autodeploy; claimed after other runs; secrets kept; cancel, audit, no notification; roles, and all or nothing. |
| `test_portability.py` (11) | Configuration export / import (SPECS §22): the export is by name and never carries a secret (sensitive values, repo token, source credential), audited; a round trip into a new space re-creates the configuration (stack `trigger_paths` included) and reports what it could not (sensitive values, a missing secret source), keeps a new autodeploy env off while secrets are missing, every write audited `via: import`; re-importing the same document changes nothing and keeps existing secrets, a changed setting is applied (a changed `trigger_paths` normalized and audited `stack.updated`); dry run writes nothing; a hand-filled secret is stored encrypted; strict validation (unknown field, duplicate keys, an invalid trigger path, unknown tier, a dependency cycle) aborts with nothing written; permissions (space admin; tiers, cloud integrations and pools reserved to an instance admin; a pool token returned once). |
| `test_deploy_key.py` (20) | `repo_auth_kind=deploy_key` (SPECS §3.1): keys from `ssh-keygen` accepted and normalized, a passphrase / public key / non-key refused (422, the value never echoed); write-only, encrypted at rest, not in the audit; SSH URL required, token↔deploy_key switch needs the new credential; the claim hands it as `ssh_private_key` with its mask values (the token's percent-encoded form too); never exported; the API's git calls use a transient `0600` key file; never sent to the VCS API. |
| `test_github_app.py` (22) | GitHub connections (SPECS §18.2) against a fake GitHub that checks the App's signature: the manifest, a `state` bound to the admin who started, keys encrypted and never returned nor logged; one space's connection serves no other; a token goes to the configured host only, new and read-only for a job, limited to its repositories, write rights for the post-back alone; a claim waits while GitHub is down and fails on a refusal; the App's secret authenticates its stacks and no other; an uninstall event is checked with GitHub; detect then import, all or nothing, audited, no run; a deleted App is replaced in place, on the same account only. |
| `test_stack_detection.py` (22) | Stack detection (SPECS §18.7): the usual layouts of backend and tfvars files, a complete backend is one state, module trigger paths and private module repositories, tool and version, names, links out of the clone never read, the suggested tier. |
| `test_service_accounts.py` (6) | Service accounts & API tokens (SPECS §23): a token authenticates, is shown once and stored hashed, never in the audit; revoked, expired, unknown tokens and a disabled account get 401; the instance role is capped at writer (create and PATCH), management is instance-admin only; no space by default; with a space-admin membership it plans and exports but can't destroy, confirm an apply nor run a mutating command. |
| `test_notifications.py` (12) | Target CRUD + audit, test delivery, unsupported states, outbox enqueue and dispatch; a retry re-sends to the failed targets only, not before its `Retry-After`, with no DB transaction open during a POST; a row out of attempts is logged at error level and counted; SSRF: delivery pinned to the vetted IP (DNS rebinding), private IPs refused at create and at delivery, no redirects, body validation does no DNS. |
| `test_inbox.py` (8) | In-app notifications: approval requests to eligible approvers by space membership, terminal notifies the triggerer, replies and mentions (only to users who can read the run), per-user feed, mark read (`ids: []` marks none), delete and clear. |
| `test_comments.py` (8) | Plan-review threads: anchors, one level of replies, edit/resolve/delete permissions, from the effective role in the run's space; every mutation audited (`comment.*`, never the body). |
| `test_metrics_ratelimit.py` (10) | Token buckets (burst, per IP) in a bounded LRU (cap, eviction, concurrent new keys); `/metrics` exposition, summed across the processes of a container; `/health` needs auth, `/metrics` doesn't; discovery clone size budget. |
| `test_observability.py` (5) | `X-Request-ID`; `/health`, `degraded` without a database; `/logs` admin-only and structured. |
| `test_worker_diagnostics.py` (2) | Diagnostics round trip over the heartbeat; admin-only. |
| `test_worker_heartbeat.py` (2) | `in_flight` drives busy/idle; a bodyless heartbeat keeps the worker online. |
| `test_worker_deregister.py` (5) | `POST /worker/v1/deregister` (SPECS §7.1) marks the worker offline, idempotently, with a worker token only, leaving its runs alone; the apply affinity hold (§7.2) waits for an online plan worker (the claim and the queue) but not for a deregistered one. |
| `test_worker_register.py` (3) | Re-registering under the same name reuses the worker row; a worker's effective labels are its pool's plus its own (the pool's win per key); a labelled environment's run is claimed only by a worker carrying its labels — its own or its pool's — never by an unlabelled one. |
| `test_pool_token_labels.py` (2) | Rotating the pool token (admin only, audited): the old one is refused, registered workers keep running; a pool's labels are editable and reach its registered workers. |
| `test_launch_scheduler.py` (21) | The `launch_workers` scheduler task (SPECS §7.5, §7.6): an `on_demand` pool's demand follows the claim's filters (space, labels, tool version incl. a minor series, one run per environment, claim order) and its launches are woken up with the pool's `x-api-key` and no body; idle workers, starting launches and registered-but-unclaimed ones subtract, `max_launches` caps; the wake-up is re-sent every retry period while pending; a failed wake-up is kept in `last_wakeup_error`; the wake-up and register timeouts fail a launch (audited, actor `system`, with the last wake-up error), a registered launch whose worker is offline is `done`; offline one-shot workers are deleted only past the retention and when no non-terminal run names them (run history kept); a pool switched to `manual` launches and wakes nothing; consecutive failed launches back the pool off (no launch before `base × 2^(n−1)`, capped; logged once per failure; then one launch at a time until a worker registers), a launch-config PATCH resets it; two overlapping pools launch one worker per run (the first by name; the other takes over once that launch failed); the queue's `launching` / `launch_failed` reasons with `launch_error` (`launch_failed` for as long as the backoff lasts); the launch metrics, `done` counted once whether the deregistration or the scheduler ends the launch; a hung launcher does not delay another pool, nor the next pass, and a failing pool does not hold back the others; the advisory lock keeps it to one replica. |
| `test_worker_pool_launch.py` (28) | A pool's launch configuration (SPECS §3.7, §7.6): manual by default; the write-only key (encrypted, never returned nor audited); an invalid or incomplete config refused at creation and on `PATCH` with a 422 whose `errors[]` locates each field (`["body", "<field>"]`, one entry per missing one); the audit of changed fields; admin only; the DB CHECK; https on a public host in production; the wake-up probe and its rate limit; export/import without the key; the migration down and up. |
| `test_worker_launches.py` (28) | On-demand launches (SPECS §7.6): a launch's `stkl_` registration token is issued while pending/launched, rotated (the old one stops working), single use, refused once expired or its launch failed, and kept by a registration the production gate refuses; the one-shot worker gets a row of its own with `launch_id`; the launcher's `launched`/`failed` reports, replays (200) and conflicts (409); a reported failure is audited `worker.launch_failed`; another pool's launch is a 404; the admin launches list (newest first, never a token); pool deletion; the deregistration of a one-shot worker marks its launch `done` (idempotently, also when the worker was already offline); the production runner gate by token kind (SPECS §7.4: `docker` from any worker, `isolated` only with a launch token, `local` never — 403 `runner_not_allowed` audited `worker.rejected`) and its claim-time re-check (`isolated` claims only with a `launch_id`); `/health` carries each worker's `pool_id` and a one-shot worker's `launch_id`; every launch change (creation, each move, a wake-up's outcome) sends a `launch_event` on `pool_<id>` only, and the `pool:<id>` WS subscription is granted to an instance admin only; a wake-up's failure goes to `last_wakeup_error`, never `error` (the terminal reason); the migrations (0051, 0052) down and up. |
| `test_ws_notify.py` (1) | Each `transition()` emits a `LISTEN/NOTIFY` signal on the run channel. |
| `test_ws_hub.py` (9) | LISTEN connection supervision: after `pg_terminate_backend` or a half-open connection (a frozen TCP relay) the hub signals a resync, reconnects and the existing subscriptions receive notifications again; subscriber queues are bounded and keep the newest; a socket's repeated subscription is deduplicated (one copy per signal, tagged with its `sub`), an `unsub` releases the channel and its slot under the cap, the distinct-channel cap closes with 1008 and unsubscribes, a lost hub connection closes sockets with 1012, a missing auth message times out with 4401. |
| `test_s3_resilience.py` (20) | Object storage failures (SPECS §11): an S3 error is never read as a missing object (no empty-state plan, no "missing saved plan" report), S3 I/O holds no run row lock, every AWS client is built once with bounded timeouts. |
| `test_ws_auth.py` (3) | WebSocket auth only from the first message: a `?token=` in the URL is never read, a non-auth first message or a bad token closes with 4401. |
| `test_seed.py` (1) | The demo seed is idempotent and yields exactly the DEV §7 graph. |

### API — end-to-end (`api/e2e/`, 1 scenario)

**`test_scenario.py::test_full_scenario`** — the DEV §7 narrative against the live stack and a real
worker running OpenTofu, on the `graph` copy (≈2 min). It drives, in order:

1. `bob` (writer) triggers `network/dev` → plan → `unconfirmed`.
2. `bob` is refused at confirm (apply needs approver+); `alice` confirms → apply → `finished`.
3. the cascade plans `app/dev` with the **real** upstream output (`used_mocks=false`).
4. `bob` triggers `app/prod` *before* `network/prod` is applied → plan uses the **mock** (`used_mocks=true`).
5. confirming the mock run is refused (409, `allow_mock_apply=false`); the run is discarded.
6. `bob` triggers `network/prod`, then is refused at confirm (writer can't apply).
7. `alice` confirms `network/prod` (approver, prod tier, 4-eyes vs `bob`) → `finished`.
8. the cascade re-runs `app/prod`, now with the **real** output (`used_mocks=false`).
9. the audit lists `run.confirmed` with `alice@dev.local` as the actor.

Every apply goes through the saved plan in S3, so the scenario needs the provisioned dev Garage.
The tier gate (an approver without `prod`) and staleness stay manual checks (DEV §3, §7).

### Worker (`worker/tests/`)

| File | Covers |
|---|---|
| `test_saved_plan.py` (17) | The plan job uploads the plan it showed, before the `after_plan` hooks; destroy runs plan with `-destroy`; `plan_options` become one `-target=`/`-replace=` argv element each on the plan (tracked and destroy), never on the apply; the apply job applies exactly the saved plan, fails closed without a usable one, reports a stale plan clearly; the plan file is never written through a checked-out symlink; the API's refusal reaches the job error. |
| `test_plan_files.py` (12) | The files a plan creates in the checkout (SPECS §7.3) travel in the saved plan and are back for the apply, a module's included, never the providers or the variable files; no hook can change them; too large or an encrypted plan → a `plan_files_not_saved` warning, the plan intact; a symlink or a path out of the checkout → nothing is applied; the isolated runner's chown is not a change |
| `test_commit_pin.py` (14) | An unpinned clone takes the env branch head; a pinned SHA off the default tip and a pinned ref are checked out exactly; an unknown commit fails at fetch; a pinned commit is the only one downloaded (one fetch, no clone of the default branch), with the stalled-transfer limits; a server refusing SHA wants (protocol v0) still gets it through the fallback, and a commit it lacks fails with its refusal; a SHA-256 repository, pinned by SHA or by ref; the plan reports its commit, with its subject and author; an apply without a pinned commit fails closed. |
| `test_backend_env.py` (12) | The managed backend reaches tofu only via `TF_HTTP_*` (never `-backend-config`), with no lock address for a read-only job; inherited `TF_HTTP_*` dropped; unmanaged unchanged; repo hooks never get it, in plan, apply and command jobs; tofu's environment carries none of the agent's `STACKD_*` settings, in all three jobs. |
| `test_hook_failures.py` (41) | At every stage and from both sources: a `fail` hook fails the job at its stage, a `warn` one lets it finish and is reported; a failing `before_apply` hook stops the apply; a hook past `STACKD_HOOK_TIMEOUT_SECONDS` is killed and fails by its `on_failure`; a hook's background process is killed when the hook exits, whether it holds the hook's output or not; a job failing on no check (init, plan, plan JSON, apply, an uncaught error) reports the checks of the stages that ran; every check result is reported with its stage, in plan and apply jobs. |
| `test_hook_secrets.py` (11) | What a repo hook can read: no saved plan, raw plan JSON, tfvars, OIDC token file, AWS config file or repo token in the workspace; the repo credential reaches the clone and `init` only, never a repo or platform hook — a deploy key (over a stand-in `ssh`) as a `0600` file while git and `init` run, a token as host-scoped git config with which a module download authenticates and writes no token, masked when `init` echoes it; a masked `plan.json` at `after_plan` (platform hooks get the raw one); symlinks a repo plants never receive a secret; the clone leaves no token under `.git/`; repo hooks get only the allowlisted worker env, platform hooks none of the agent's `STACKD_*` settings; command runs still read the tfvars; the real OpenTofu end to end. |
| `test_exit_codes.py` (17) | A plan succeeds only on exit 0 or 2: an error, the watchdog's kill (124), a signal or any other code fails the job with the reason; an apply or command fails on any non-zero code; a plan without its JSON document (`show -json` failed or printed no JSON object) fails closed. |
| `test_state_observation.py` (20) | Out-of-band detection on the agent (SPECS §19.7): only `serial`/`lineage` are kept from `state pull` (an empty state → nulls, anything else refused without its content); with `observe_state`, a check after `init` (plan, apply, mutating command) and a baseline after the apply / command whatever its exit; none without it; a failed read, a timeout or a refused report only warns; the state never reaches an event, the run's log or the disk. |
| `test_command_run.py` (16) | A command's time budget follows `cred_phase`: apply budget when mutating, default cap when read-only, apply budget when missing (fail closed); an over-budget command fails with a clear message; `force-unlock` runs with `-force` added by the agent; args are passed in the API's order. |
| `test_authed_url.py` (53) | The repo token is percent-encoded into the clone URL (git dials the real host); other URLs unchanged; a failed clone or pinned-commit fetch masks both token forms. |
| `test_repo_credentials.py` (7) | `GIT_SSH_COMMAND` with the deploy key only (`IdentitiesOnly`); the key file `0600`, outside the checkout, gone after use; a real fetch of a pinned commit over a stand-in `ssh` (one connection); the token's `insteadOf` config rewrites the repo host's https / `git@` / `ssh://` URLs and nothing else (checked with `git ls-remote --get-url`); the masker covers the token's URL form. |
| `test_init_cmd.py` (9) | The `init` command for managed state and for unmanaged partial backends (file, inline map, both); the state backend identity's `-backend-config=profile=` comes last, never on managed state. |
| `test_var_files.py` (19) | An environment's repo var files (SPECS §3.4): `-var-file=` on the plan (tracked, drift, destroy) in order, then Stackd's JSON and HCL files; none on init, show, the saved plan's apply, nor without var files; `import`/`refresh` get them before their args, the other commands neither get nor need them; a missing file, a directory, or a path or symlink leaving the checkout fails the job before any tofu step, naming the file and the env; the precedence end to end on the real tool (skipped without one). |
| `test_security.py` (6) | Repo-hook env stripped of cloud credentials and sensitive values; the cleartext tripwire on plan and output JSON. |
| `test_masking.py` (16) | Masking (all secrets in one pass, literals not patterns, longest first, overlapping secrets masked whole); platform hooks before repo hooks; plan summary and first error from tofu's JSON events (counters a newer tool reports kept, forgets counted from the plan JSON); the masked plan JSON hides every sensitive value and keeps the rest, and a non-JSON document is masked as text. |
| `test_workspace.py` (9) | `hcl` tfvars written verbatim; token injection into HTTPS clone URLs; the backend override never written through a repo-planted symlink; a workspace handed to the runner user is chowned once after the clone, then each file the agent writes is created with that owner. |
| `test_concurrency.py` (3) | The in-flight counter; `STACKD_MAX_CONCURRENT_JOBS` default and floor. |
| `test_cancel.py` (8) | Stopping a job (SPECS §4.1): SIGINT stops the tool, one ignoring it is killed after the grace period; a stop between two commands starts no next one; past the point of no return a stop no longer applies; a command completing despite the signal is not a stop; the registry finds the job (an early cancel remembered); a canceled job is reported `job_canceled`, not failed. |
| `test_drain.py` (22) | Graceful drain on SIGTERM/SIGINT (SPECS §7.1): first signal drains, second forces; no claim once draining, a job claimed during the signal still runs, a full slot still notices the drain; in-flight jobs finish then exit 0, the claim in flight awaited; past the timeout or on a second signal the cancel path stops the jobs (a job registered after it too), reported `job_failed` `worker_shutdown` — `job_canceled` when the API also asked; a job that never ends is abandoned; `run()` end to end with real signals: drained → 0 with the job's report and heartbeats during the drain, then a deregistration after the last heartbeat — a failing one never blocks the exit, one short call —, timeout and second signal → 1 without one. |
| `test_registry_auth.py` (32) | Private registry pulls (SPECS §7.4): an image reference's registry host (port, `localhost`, Docker Hub defaults) and a config key's; `auth`, `username`/`password` and `identitytoken` entries → the base64url `X-Registry-Auth` JSON, sent on the pull only, none when anonymous; credential-helper entries skipped; a broken or missing file refuses to start, never quoting its content; secrets out of `repr`, logs and pull errors (stream and HTTP); the file never reaches a job's environment. |
| `test_docker_runner.py` (14) | The `docker` runner (SPECS §7.4): job containers hardened and mounting the workspace, repo-hook containers the checkout only, none of the host's env; the plugin cache writable for `init` only, read-only otherwise, absent for repo hooks (spec and real containers); a root agent chowns no tree per command; the line splitter stays linear on a multi-MB line; output, env and exit code; timeout kills the container; nothing a command starts outlives it; no secret file for a repo hook; unprivileged, read-only rootfs; stdout/stderr kept apart. Real containers, skipped without a daemon. |
| `test_docker_job.py` (1) | A whole plan → apply on the `docker` runner with a real tofu in the test image; skipped without a daemon or the image. |
| `test_one_shot.py` (14) | One-shot mode (SPECS §7.1, §7.6): `STACKD_ONE_SHOT` needs a `stkl_` `STACKD_LAUNCH_TOKEN` (and a launch token needs one-shot), a typo refuses to start, concurrency forced to 1, the idle budget's default; the client never renews a one-shot registration on a 401; `run()` end to end against a fake API: one job claimed though more are offered, reported, then deregister and exit 0; no job within the idle budget → deregister, exit 0; a 401/403 at registration → exit 1 at once, no retry; an unreachable API retried within the budget then exit 1, a transient 503 then success; a 401 on the claim → exit 1 without registering again; SIGTERM during the job drains it (exit 0), past the drain timeout stops it (`job_failed`, exit 1, no deregistration). |
| `test_microvm.py` (24) | The agent in a Lambda MicroVM (SPECS §7.6): `/ready` and `/validate` refuse an image without a tool or the needed capabilities; `/run` starts one agent only, answers a repeat, refuses a bad payload without quoting it, never logs the launch token; the MicroVM is terminated whatever the agent's exit code; `TerminateMicrovm` signed as botocore does, retried, its failure logged without credentials. |
| `test_runner_setting.py` (5) | `STACKD_RUNNER` only `local`, `docker` or `isolated` (no silent fallback); `docker` needs runner images; the runner is declared on every registration. |
| `test_isolated_runner.py` (39) | The `isolated` runner (SPECS §7.4): the uid range and its leases (round-robin, a uid whose sweep failed never reused), the capability check and the refusal to start, what each command is handed (the workspace, the checkout only for a repo hook, the cache for `init`) and taken back, chown walks that follow no link and skip hard links, the sweep before and after each command, a swapped working dir failing the job; `no_new_privs` inherited (Linux). As root on Linux (CI: a `sudo` step): a fresh uid per command with private HOME/TMPDIR, nothing it starts outlives it (a `setsid` daemon included, one holding the output pipe neither), the agent's env and memory out of reach, a secret file readable by its command only, `/tmp` leftovers removed, timeout, another uid kept out of the checkout. |
| `test_worker_labels.py` (8) | `STACKD_WORKER_LABELS` (`key=value,…`) parsed; a malformed value or a repeated key refuses to start; the agent registers with its labels and keeps them on a re-registration. |
| `test_log_flush.py` (11) | The agent's log buffer (SPECS §5.1, 1 s / 32 KB): a quiet command's line is sent on time, not with the next one; a chunk goes once the size is reached; the rest on exit; masked; an API refusing every log POST never ends or kills the command; a hung API never stalls it (far more than a pipe buffer of output); a chunk is sent again until taken, in seq order; a 4xx chunk is dropped; a full buffer drops lines and says so; the job's end gives up in time; a non-UTF-8 byte does not end the command. |
| `test_client_retry.py` (15) | The worker→API retry policy (SPECS §7.3): transport errors, 5xx and 429 retried with backoff (`Retry-After` honoured) for a bounded time, a 4xx never; the claim retries only what the API never processed, and gets its `wait` on its timeout; a saved-plan 503 retried then failing closed; a repeated terminal event takes the 409 as its acknowledgement (not "Not your job", not without an ambiguous attempt); a 401 re-reads a rotated pool token file; a transient re-registration failure is retried. |
| `test_apply_report.py` (4) | A successful apply's report is retried until it gets through, never turned into `job_failed` — not even past the apply window; a refused report is not retried; the same for a command that ran; a failed `outputs.json` copy does not fail the job. |
| `test_tools.py` (4) | Tool versions the worker declares: exact and series picks; runner images pinned by digest; the docker runner declares its images; the local runner probes the binaries on `PATH`. |
| `test_oidc_precedence.py` (2) | With OIDC credentials, the host's own AWS credentials never reach tofu or a platform hook; without them, the static fallback is untouched (SPECS §10.5). |
| `test_aws_profiles.py` (17) | The generated AWS config file (SPECS §10.6): `[default]` mirroring the default role and one `[profile <name>]` per named profile with the job's token file and session name, parsed as INI; written 0600 only while a command runs, never through a planted symlink, absent without OIDC credentials; a name or value that could break out of its line or section fails the job; the platform's `AWS_CONFIG_FILE` wins over the host's and the run's, `AWS_PROFILE` is never set, the host credentials file is masked; without a default role, no `[default]` section, the run's static credentials stay, and the `local` runner keeps the host's own files, less the names the job defines (never `isolated` nor `docker`). |
| `test_repo_hook_policy.py` (2) | Repo hooks at the apply stages run only on a tier that allows them; elsewhere skipped with a warning (SPECS §8.3). |
| `test_runner_diag.py` (2) | A tofu diagnostic is expanded to its detail and location; only `change_summary` and error events are kept, every event still streamed. |
| `test_git_resilience.py` (5) | The agent's git against a stalled host (a stand-in `ssh`): the branch clone and the pinned fetch fail at `STACKD_GIT_TIMEOUT_SECONDS`; a stop request interrupts them (`JobCanceled`); a job stopped before its clone runs no git. |
| `test_plugin_cache.py` (5) | `STACKD_PLUGIN_CACHE_DIR` (SPECS §7.4): `init` gets `TF_PLUGIN_CACHE_DIR`, runs under the host-wide lock and without `TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE`; nothing changes without the setting; a second `init` waits for the first, a stop request ends the wait; the docker runner gets the cache. |
| `test_known_providers.py` (16) | The plugin cache of a stack without a lock file (SPECS §7.4): the second `init` installs nothing; a stack never gets the version of another's constraints; a new version is used within a day; nothing is learnt from a pull request, from a package the checkout brings or from one the registry does not give; a committed lock file, `terraform.d` or `TF_CLI_*` leave `init` as it was; a damaged package is installed again |
| `test_plan_json.py` (1) | The plan job parses `show -json` once; the forget count, the tripwire (reading the clear values) and the masked artifact all come from it. |
| `test_credential_deadline.py` (14) | The job's credential deadline (SPECS §7.4): `exp - iat` of the state and OIDC tokens, anchored at the claim, the first to expire wins, an unreadable token falls back to the documented window; every step's timeout cut to it less 60 s (hooks included); an apply or a mutating command not started with too little left (through `_run_job` too), else its budget cut and logged; a plan cut to its 30 min OIDC token, unless it is only there for the profiles of the space; no deadline without short-lived credentials. |
| `test_errored_state.py` (6) | `errored.tfstate` (SPECS §7.3): uploaded byte for byte before the failure is reported and the workspace removed, never logged; kept `0600` on the worker when the API refuses it; none after a successful apply; one the command did not write, a symlink or a FIFO never read; a mutating command's too. |
| `test_orphans.py` (9) | Startup cleanup (SPECS §7.4): stale workspaces removed, a running job's (locked) kept, nothing but job-id directories touched; a SIGKILLed holder's workspace reaped; a job waits for its workspace's lock; orphan containers removed only when their workspace is free and under this root; job containers labelled with their workspace; a real orphan container killed and removed (skipped without a daemon); a failing cleanup never stops the agent. |
| `test_backoff.py` (6) | Capped exponential backoff with jitter, reset on success, for failed claims and registrations (SPECS §7.1); a runner image pull fails past `STACKD_DOCKER_PULL_TIMEOUT_SECONDS`, cut to the job's deadline. |
| `test_diagnostics.py` (3) | The diagnostics bundle lists env var names, never values; on the `docker` runner it asks the Docker Engine API for the job containers and lists the pinned images; an unreachable engine is reported, not fatal. |
| `test_heartbeat.py` (3) | The heartbeat lists the jobs running here with a 10 s timeout (none without a registry); one failing command doesn't drop the others; diagnostics are collected off the heartbeat thread, once even if delivered again meanwhile. |

### Terraform modules (`deploy/terraform/`)

Counts are `run` blocks.

| File | Covers |
|---|---|
| `aws-ec2-workers/tests/module.tftest.hcl` (7) | The defaults, the host's role limited to its token, images, logs, group and sessions; public images, one's own KMS key and security groups; refused: an image tag, an unknown tool, a token in `extra_environment`, `STACKD_DOCKER_NETWORK=host`, a stop grace longer than the lifecycle hook. |
| `aws-ondemand-workers/tests/module.tftest.hcl` (11) | The Fargate launcher: the defaults, one's own security groups, ephemeral storage; refused: another `compute`, missing subnets or image, an image tag or short digest, an http API URL, a token in `extra_environment`, a bad architecture. |
| `aws-ondemand-workers/tests/microvm.tftest.hcl` (5) | `compute = "lambda_microvm"`: the defaults, one's own egress connector; refused: no MicroVM image, Fargate inputs, a payload too long. |
| `aws-microvm-worker-image/tests/module.tftest.hcl` (5) | The defaults, a public x86 image; refused: an image tag, another memory size, a bad architecture. |

### Front (`front/`)

- **vitest** (`pnpm test` = `vitest run`, jsdom, `src/**/*.test.{ts,tsx}`). Counts are `it`/`test`
  declarations; `tokens.test.ts` expands to 136 cases.

| File | Covers |
|---|---|
| `src/identity/identity.test.tsx` (32) | `StateBadge` (applied vs no changes, where a run failed, the decision signal in text); `RunActionBar` (why bob can't confirm, alice's four-eyes context, no confirm/discard on a finished run, stopping a plan in one click and an apply in a deliberate second one, a stop already requested); `TypeToConfirm`; `EnvCell` wrapping and the `⇄ CHANGED OUTSIDE` modifier. |
| `src/identity/ProvenanceBadge.test.ts` (5) | Provenance parsing: prefixed kinds, `secret_fallback`/override vs bare secret, a credential shadowed by the OIDC integration, bare layers, unknown token → stack. |
| `src/lib/lib.test.ts` (46) | `runOutcome`, the phase rail's segments, `envSummary` (DESIGN §2.3, the out-of-band modifier), permissions mirroring the API gates (stop, cancel, confirm, mock, destroy, missing tier, a rollout creator held to four-eyes), `planParse`, `logModel`, the cascade walk, time formatting. |
| `src/lib/logModel.test.ts` (8) | The incremental log model: an appended chunk processes only its own lines, same result as a full build whatever the arrival order (out-of-order chunks rebuild), earlier snapshots untouched, the plan section's identity kept while other lines stream, a replaced list rebuilt; `mergeChunks` does not re-key merged chunks and still de-duplicates. |
| `src/identity/LogViewer.test.tsx` (7) | Search strips ANSI once per line: an appended chunk strips only its own lines. |
| `src/ui/ErrorBoundary.test.tsx` (6) | A throwing child renders the failed banner while siblings survive; Retry renders it again; a new reset key (another run) clears it; at the route level, navigating clears it. |
| `src/styles/tokens.test.ts` (4 `it.each`, 136 cases) | Re-checks the DESIGN §3.1 contrast table against `tokens.css`, both themes. |
| `src/features/audit/auditModel.test.ts` (11) | Audit rows: targets and links, context summary without credential-like keys, consequential rows flagged, action groups, URL filters. |
| `src/features/overview/attention.test.ts` (15) | Overview attention buckets (needs you / waiting / mocked / failures, drift and state changed outside Stackd, stale plans) and matrix columns, lines and filters. |
| `src/features/overview/Matrix.test.tsx` (5) | The matrix: one column per tier and one cell per environment, several in a tier on their own lines; names shown only where the tier does not say them; one tab stop; keyboard moves over the gaps; Enter and r. |
| `src/features/queue/queueModel.test.ts` (11) | Queue grouping and blocking reasons in words (holder run, no worker, apply reservation, a decision pending, the env's own lock, a claim backoff with its glyph and time left), filters, wait time. |
| `src/features/environments/EnvState.test.tsx` (5) | State tab lock: the held state lock with its holder run (or none), force-unlock admin-only and offered only while a state lock is held (not on `env.locked`), typed-name confirmation then reload. |
| `src/components/PlanOptions.test.tsx` (6) | Plan-option addresses parsed one per line (deduplicated), null for a full plan; the Targeted / Replace chips carry a label and the addresses; command options built from the allowlist only, options first. |
| `src/features/runs/CheckList.test.tsx` (11) | Check results with their stage and a label, not colour alone; fallback to `checks` for older runs; the rail's Checking segment. |
| `src/features/rollouts/rolloutModel.test.ts` (6) | Rollout members by level, plan summary, pending members, approval lifetime, progress, a label and glyph for every state. |
| `src/features/rollouts/clone.test.ts` (4) | `parseLabels` for the clone dialog. |
| `src/features/rollouts/CloneNotes.test.tsx` (4) | Clone notes and warnings (label-attached sets, what is not copied, uncloned upstream, tier change), in words. |
| `src/features/settings/userChanges.test.ts` (2) | Staged user changes: only real differences, summarised in words. |
| `src/components/StackGeneralPanel.test.tsx` (7) | The webhook secret field follows the API's writer gate: shown to a writer, hidden from a reader; a deploy key goes in a multi-line field and is sent whole, a stored one is never filled back and is omitted when left blank; a token stays a password input. With the GitHub App: module repositories instead of a secret. |
| `src/features/github/ImportPage.test.tsx` (12) | Connect GitHub and import (DESIGN §5.12): the manifest posted to GitHub, the code sent once, the installation checked with the API and never read from the URL; nothing ticked at first, only ticked stacks and environments with a tier are created, name clashes, a refused import keeps the review. |
| `src/components/cloudIntegrationModel.test.ts` (23) | The cloud integration form (SPECS §10, §10.6): the API object round-trips (profiles sorted, the state profile followed through a rename, values trimmed); the API's rules mirrored per field — role ARN, region, session duration, profile name (charset, length, `default`, duplicates), at most 50 profiles; a state profile next to a backend config `profile` refused; the default roles optional next to a profile, both or neither; the space's profiles an environment does not replace; the apply roles listed as untested, the state one flagged; template placeholders filled only when given, JSON-escaped. |
| `src/components/CloudPanel.test.tsx` (22) | The cloud integration panel (DESIGN §5.8): empty state with "Configure OIDC" for an admin only, read-only with its reason for others; the profiles inherited from the space, tested (a refusal is no error of the environment) and replaced by name; the shadowed-credentials warning; the state profile edited above the other profiles of an unmanaged env, a one-line note for managed state; an invalid field blocks Save with its error under it; Save sends the whole object and shows the API's 422; Test plan roles shows a row per plan role (assumed role or STS error, the state backend marked) and every apply role as not testable, or why the test could not run; removal needs the typed env name; the AWS setup section is fetched on first open for any reader (providers, trust policies, warnings, notes, copy buttons) and its state template inputs only substitute placeholders, never sent. |
| `src/api/stream.test.tsx` (7) | The WS hub against a fake socket: a signal reaches its channel's listeners only; a channel is unsubscribed when its last listener unmounts, not on a same-commit remount; a reconnect re-subscribes, invalidates every query but `meta.streamed` ones and hands listeners `resync`; 1012 reconnects promptly whatever the backoff, 1008 too unless it repeats. |
| `src/features/runs/useRunPage.test.tsx` (4) | Run log catch-up: a phase signalled while its fetch is in flight is fetched again; a signal received while the whole log loads waits for it; every phase is fetched after a reconnect and when the run ends. The plan is parsed once the run has left `planning`, and not again as apply chunks stream in. |
| `src/auth/refresh.test.ts` (6) | Session upkeep: a 401 refreshes once and replays with the new token (CSRF header kept); concurrent 401s share one refresh; a refused refresh loses the session (no replay, session query → `null`); no refresh for a request sent without a token; the proactive refresh at ~80% of the token's lifetime; queries never retry a 4xx, a 5xx or network error twice. |
| `src/features/workers/poolLaunchModel.test.ts` (13) | The pool launch form (SPECS §7.6): mirrors the API's rules (URL, https when the API runs in production, exact versions, max launches, the write-only key), sends only what changed; the API's 422 field errors located on the launch fields; a launch's error text (terminal error, else a pending launch's last wake-up failure); a task ARN read by its task id. |
| `src/features/workers/PoolsPanel.test.tsx` (19) | Pool creation and launch settings (DESIGN §5.9): the space, the current one by default; validation before sending, https required in production, the API's 422 field errors under their fields (a banner for the others), a stored key shown as set and sent only when replaced, the wake-up probe; recent launches in words with the last wake-up failure of a pending launch. |
| `src/features/workers/WorkersPage.test.tsx` (2) | The one-shot badge placed from `/health` alone (no `/workers` poll), opening its pool's launches for an admin only. |
| `src/features/workers/launchSignals.test.tsx` (2) | A pool's `launch_event` invalidates its launches and the queue; a non-admin subscribes to no pool channel. |
| `src/api/streamAuth.test.ts` (2) | A socket closed with 4401 refreshes the token and reconnects at once with the new one; a refused refresh stops reconnecting (`idle`). |
| `src/api/client.test.ts` (4) | API errors: a 422 keeps where and what, never the offending input; other refusals carry no field list. Downloads: the file name read from `Content-Disposition`, returned with the body. |
| `src/app/CommandPalette.test.ts` (1) | The command palette finds a run by its short id (the last 8 characters) or the start of its full id, once each. |
| `src/app/DocumentTitle.test.ts` (5) | The page title: most specific name first, a needs-you count only when there is one (a floor when incomplete), each route named from its URL, a run's status worded like its badge. |
| `src/app/SpaceContext.test.tsx` (5) | The active space stays in the URL: `?space=` written on the instance pages whatever link led there, kept after a run page, kept on reload; nothing with a single space. |
| `src/app/connectivity.test.tsx` (7) | A lost session tags the URL with its reason, cleared once signed in again; the browser's offline / online events; unsaved edits ask before an in-app link, a navigation by code or a reload, nothing asked when none is pending. |
| `src/app/notificationModel.test.ts` (3) | The bell: a run's current state wins over the notification's, a decision request is resolved once its run left `unconfirmed`, open decisions first and one run's items folded. |
| `src/components/DependenciesPanel.test.tsx` (2) | A dependency passing no output is flagged; the upstream's real outputs are offered, free text only as an explicit fallback. |
| `src/components/NotificationsPanel.test.tsx` (5) | Notification targets: https only, checked before the API; the API's refusal shown on its field; why a test delivery failed; a list that failed to load is not "no target". |
| `src/components/VariablesEditor.test.tsx` (4) | Variables grouped by kind with what each becomes in the run; a name that is not a Terraform identifier refused before sending; the sensitive mark. |
| `src/features/environments/EnvInputs.test.tsx` (5) | The next run's inputs: the value used first, then the overridden ones; mocks, missing and sensitive outputs shown as such; a failed load said. |
| `src/features/environments/EnvSettings.test.tsx` (17) | Environment settings: var files in order; changes that weaken protection (tier without four-eyes, wider apply right, managed state off) counted and confirmed by typed name; the lock; labels no online worker of the space carries; deletion blocked by an active run. |
| `src/features/environments/promotion.test.ts` (2) | The next environment is suggested after the first successful apply only, never on the last stage. |
| `src/features/graph/edgeLabel.test.ts` (1) | A graph edge says which outputs the dependency passes, or that it passes none. |
| `src/features/overview/NewStackDialog.test.tsx` (3) | Stack creation: a name that is not a slug refused first; after a failed repository check, edit the stack or delete it. |
| `src/features/bulkPlans/BulkPlanPage.test.tsx` (8) | A bulk plan's report: the order of what needs a look and the reasons in words, why a plan waits, planning the failed ones again, the warning before a plan that applies by itself, cancel, a reader's view. |
| `src/features/overview/OverviewPage.test.tsx` (12) | The space is read in one request; a failed load is shown as such, never as "No stack yet"; a failed refresh keeps the last state and says its age; the real-input plan behind a mocked run linked; a long attention group opened in full, the filters applied to it; a new decision announced, not on first load; the filter keeps every keystroke and follows the URL. |
| `src/features/data/spaceEnvs.test.tsx` (4) | The space's shared read: one request, a subscription per environment; a burst of run events re-reads it once, then at most every 2 s, without losing the last one or keeping a read that predates it; a failed read keeps the last entries. |
| `src/features/queue/BlockerReason.test.tsx` (2) | Queue reasons of on-demand pools: a launch under way with its last wake-up failure, a failed launch with its error. |
| `src/features/runs/RunPage.test.tsx` (18) | The run page: the secrets a pull request's plan did not get; errors told apart from absences (503, network, 404, missing logs or plan); Shift+D, never a bare D, ends a run; a cascade behind a mocked plan; a failed check's output and origin; who discarded the run; the phone's action bar. |
| `src/features/settings/awsProfiles.test.tsx` (7) | The AWS profiles of a space (DESIGN §5.10): the whole set saved, the form following the stored set until an edit, then a save that would undo someone else's change blocked, a warning before one goes away, read-only with its reason for others, the IAM documents fetched for the ticked tiers only. |
| `src/features/settings/SettingsPage.test.tsx` (6) | A space admin manages the members without the instance's user list; an instance admin creates a space; Settings open on Preferences, follow the section and space of the URL, hide the instance sections from a non-admin, ask before the space picker drops pending edits. |
| `src/features/settings/githubConnections.test.tsx` (2) | Replacing a GitHub App: the new one is registered on the connection's account, organization or personal. |
| `src/features/settings/importReport.test.ts` (7) | Configuration import: the file checked and summarised, changes grouped by operation then kind, skip reasons, missing secrets and warnings in words. |
| `src/features/settings/oneTimeSecrets.test.tsx` (4) | An API token, or a pool token created by an import, is shown once, then gone from the screen and the cache; the import's dry run, a refused file, a 422's fields without their input. |
| `src/features/settings/serviceAccountModel.test.ts` (5) | Service accounts: the API's name pattern, reader or writer only at instance level; tokens revoked, expired or active, days left, 1 to 365 days. |
| `src/features/stacks/validation.test.ts` (4) | Stack form rules: slug names, variable names by kind, a tier suggested from the environment's name, repository URLs git can clone. |
| `src/features/workers/poolSetup.test.ts` (4) | Pool labels parsed as `STACKD_WORKER_LABELS`; the agent's start commands name the variables it reads; diagnostics show "not installed" or a short message, not a raw Python error. |
| `src/lib/docs.test.ts` (12) | Every help link lands on a page and heading that exist in `docs/guide/`, with MkDocs' slugs: renaming a linked heading fails here. |
| `src/lib/ids.test.ts` (2) | A short id is the random tail of a UUIDv7, not its timestamp prefix; anything else is truncated. |
| `src/ui/HelpLink.test.tsx` (1) | A help link is named, opens the guide in a new tab and says so. |

- **Playwright** (`pnpm e2e`, `e2e/happy-path.spec.ts`): one smoke test — dev login as admin
  reaches the overview of a space (`/s/<space>`) — against a running dev stack (`PW_BASE_URL`,
  default `http://localhost:5173`). Not run by CI yet.
- **Ladle stories** (`pnpm ladle` / `pnpm ladle:build`) pin the identity components visually (the
  DESIGN §8 contract), in `src/identity/`: `StateBadge`, `PhaseRail`, `ProvenanceBadge`,
  `LogViewer`, `PlanDiff`, `RunActionBar`, `EnvCell`, `TypeToConfirm`; plus `Brand`
  (`src/app/Brand.stories.tsx`) and a `Checkbox` story (`src/components/ui.stories.tsx`).

---

## 5. Counts

The totals move with every change, so none are recorded here: count them. The per-file counts of §4
are indicative.

```bash
cd api && uv run pytest --collect-only -q | tail -1      # unit + integration
cd worker && uv run pytest --collect-only -q | tail -1
cd front && pnpm exec vitest list | wc -l                 # one line per case
```

---

## 6. Adding a test

- **Touching runs / permissions / cascade?** Add an integration test in `api/tests/` using the
  `client` fixture and the `conftest_phase2` helpers, and make sure `task e2e` still passes (it's
  the core contract — CLAUDE §6).
- **A new mutating endpoint?** Assert it writes an `audit_event` in the same transaction
  (invariant #2) — pattern it after `test_audit` / the CRUD tests.
- **Pure logic (no I/O)?** A plain unit test (see `test_permissions.py`, `worker/tests/test_masking.py`).
- **Don't mock the DB.** Use the real testcontainer; if you need AWS, use moto (see
  `test_state_backend.py`, `test_oidc.py`).
- **Isolation:** the `client` fixture wipes `runs` before each test; if your test seeds rows that
  the global `/graph` or cross-space queries would surface, clean them up in a `finally` (see
  `test_seed.py`).
