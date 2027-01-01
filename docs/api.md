# API

Stackd exposes two REST surfaces under versioned prefixes:

- **`/api/v1`** — the human/automation API (auth, spaces, stacks, environments, variables, runs,
  rollouts, hooks, dependencies, notifications, audit, state management, workers, health, logs).
- **`/worker/v1`** — the worker (agent) API: register, heartbeat, claim, events, logs, artifacts
  (including the saved plan the apply job downloads), command results, deregister (a clean exit),
  and the on-demand launcher's calls (`POST /launches/{id}/token` → a single-use `stkl_`
  registration token, `POST /launches/{id}/status` → `launched` | `failed`, SPECS §7.6). Workers
  authenticate with a pool/worker token — or, for a one-shot worker's registration, its launch
  token; humans never call this.

Outside these prefixes: the Terraform HTTP state backend (`/state/v1/{env_id}`, used by tofu with
a per-job state token), the OIDC issuer (`/.well-known/openid-configuration`, `/oidc/jwks`), and
two unauthenticated probes, `/healthz` and `/metrics` (Prometheus).

Errors follow **RFC 9457** (`application/problem+json`); validation errors are a 422 problem with
an `errors` list; `detail` is always a string. Stack, environment and tier names are slugs
(`^[a-z0-9][a-z0-9-]*$`, ≤ 63 characters) and variable names Terraform identifiers
(`^[A-Za-z_][A-Za-z0-9_-]*$`) — checked on create and on a rename, not on existing rows. Every
response carries an `X-Request-ID` header (echoed from the request when it sends one).

A few sensitive routes are rate-limited per client IP (in-process, per replica) and answer **429**
when the bucket is empty:

| Routes | Per minute | Burst |
|---|---|---|
| the Google login callback and `POST /auth/refresh`, together | 30 | 15 |
| `POST /webhooks/github` | 120 | 40 |
| `POST /environments/{id}/discover-inputs` and `POST /github/apps/{id}/detect`, together | 10 | 5 |
| `POST /worker-pools/{id}/wakeup-probe` | 10 | 5 |

## Authentication

Human endpoints take a Bearer **access token** (a 15-minute JWT). In dev, get one via dev login:

```bash
TOKEN=$(curl -s -X POST localhost:8000/api/v1/auth/dev/login \
  -H 'content-type: application/json' -d '{"persona":"alice"}' | jq -r .access_token)
curl -s localhost:8000/api/v1/stacks -H "Authorization: Bearer $TOKEN"
```

In production, authentication is Google OIDC (PKCE) with a rotating refresh token; mutating calls
on `/refresh` and `/logout` use a CSRF double-submit token.

**Automation** (CI, scripts, scheduled exports) uses a **service account** and its API token
([SPECS §23](SPECS.md)): an instance admin creates the account, grants it a space membership, and
mints an expiring token, shown once — in the UI under **Settings → Service accounts** (the
membership under **Settings → Space → Members**), or over the API:

```bash
SA=$(curl -s -X POST $STACKD/api/v1/service-accounts -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"ci-github","role":"writer"}' | jq -r .id)
curl -s -X PUT $STACKD/api/v1/spaces/$SPACE_ID/members -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"user_id\":\"$SA\",\"role\":\"writer\",\"allowed_tiers\":[],\"can_destroy\":false}"
TOKEN=$(curl -s -X POST $STACKD/api/v1/service-accounts/$SA/tokens -H "$AUTH" \
  -H 'content-type: application/json' -d '{"name":"github-actions","expires_in_days":90}' | jq -r .token)
curl -s -X POST $STACKD/api/v1/environments/$ENV_ID/runs -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{}'
```

A service account reads and plans — it **never confirms** an apply, a destroy, a mutating command
or a rollout: that stays a named human's decision. Expiry, revocation and the other limits:
[Service accounts](guide/access.md#service-accounts).

## Interactive reference

The API is FastAPI, so the full, always-current schema is served by the running instance:

- **Swagger UI** — `/docs` (disabled when `STACKD_ENV=production`; ReDoc is not served)
- **OpenAPI JSON** — `/openapi.json` (served in every mode, production included)

## The main surface

A curated map, paths relative to `/api/v1` unless noted (the [Specification](SPECS.md) §12 is the
exhaustive list):

| Area | Examples |
|---|---|
| Auth | `GET /auth/google/start` + `/callback`, `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/me`, `POST /auth/me/onboarded`; dev only: `GET /auth/dev/personas`, `POST /auth/dev/login` |
| Spaces | `GET/POST /spaces` (each with `my_role`, your effective role in it), `GET /spaces/{id}/overview` (the space in one read: its `stacks` and `environments`, each with the `runs` that decide its state — not its history), `GET/PUT /spaces/{id}/members`, `DELETE /spaces/{id}/members/{user_id}`, secret sources under `/spaces/{id}/secret-sources`, `POST /spaces/{id}/environment-clones`, configuration `GET /spaces/{id}/export` / `POST /spaces/{id}/import[?dry_run=true]` (space admin, [Backup & restore](guide/backup-restore.md)) |
| Stacks | `GET/POST /stacks`, `GET/PATCH/DELETE /stacks/{id}` (409 while a run is active), `POST /stacks/{id}/check-repo` |
| Environments | `GET /environments` (all those of your spaces), `GET/POST /stacks/{id}/environments`, `GET/PATCH/DELETE /environments/{id}` (settings, incl. the repo `var_files` passed as `-var-file=`, SPECS §3.4, and `locked`: no run of the environment starts while it is `true`), `GET /environments/{id}/resolved-variables` (what the next run injects: layered entries with `shadowed`/`shadowed_by`, plus `kind: "dependency"` entries with `upstream`, `output_name`, `mock`, `missing`, SPECS §3.4), `POST /environments/{id}/refresh-head`, `POST /environments/{id}/discover-inputs` ([Discover inputs](guide/variables.md#discover-inputs)), `POST /environments/{id}/out-of-band-change/acknowledge` (a state changed outside Stackd, SPECS §19.7) |
| Variables & sets | variables CRUD (stack/env/set), variable sets + attachments (tier/stack/env of the set's space) |
| Runs | `POST /environments/{id}/runs` (optional `targets`/`replace`: a targeted / replace plan; `with_downstream`: plan with downstream), `/commands` (incl. `force-unlock` on an unmanaged backend, admin), `/promote`; `GET /environments/{id}/runs` (newest first, `limit` ≤ 500 — default 200, next page via the `X-Next-Cursor` header passed back as `before`; `view=summary` drops `check_results`/`variable_provenance`); `GET /runs/{id}` (both carry `ended_by_user_id`, `triggered_run_ids`, `blocked_by_run_id`, `waiting_run_ids`, SPECS §3.5), `POST /runs/{id}/confirm`/`discard`/`cancel`, `GET /runs/{id}/logs` (`phase`, `after_seq`, `limit`; + `/logs/download`)/`plan`/`checks`, `POST /runs/{id}/vcs/resync` |
| Rollouts | `GET/POST /rollouts`, `GET /rollouts/{id}`, `POST /rollouts/{id}/approve`/`retry`/`cancel` |
| Bulk plans | `GET /bulk-plans?space_id=`, `POST /bulk-plans` (`space_id`, `environment_ids`: 1 to 500), `GET /bulk-plans/{id}` (`counts` and one entry per run with its `outcome`), `POST /bulk-plans/{id}/cancel` ([Bulk plans](guide/runs-and-approvals.md#bulk-plans)) |
| Comments | `GET/POST /runs/{id}/comments`, `PATCH/DELETE /runs/{id}/comments/{cid}` ([Run comments](guide/collaborating.md#run-comments)) |
| Hooks | `GET/POST/PATCH/DELETE /stacks/{id}/hooks` and `/environments/{id}/hooks` |
| Dependencies | `GET/POST /environments/{id}/dependencies`, `DELETE /dependencies/{id}`, `POST /stacks/{id}/dependencies/link-by-name`, `GET /environments/{id}/outputs`, `GET /graph` |
| State | `GET /environments/{id}/state/versions`, `GET …/state/lock` (the held lock and its holder run, or `null`), `POST …/state/import-session`, `DELETE …/state/lock` (force-unlock) |
| AWS profiles | `GET/PUT /spaces/{id}/aws-profiles` (`{profiles: {name: {plan_role_arn, apply_role_arn, region}}}`, inherited by every environment of the space, §10.6; `PUT` replaces the set, instance admin, `409` when its optional `expected` is no longer the stored set) + `GET …/aws-profiles/aws-setup?tier=…` (the IAM documents for the tiers given, at least one) |
| Cloud | `GET/PUT/DELETE /environments/{id}/cloud-integration` (default plan/apply roles — optional next to a profile —, region, `profiles`: named AWS profiles → roles, `state_profile`: the one an unmanaged backend's `init` uses, §10.6) + `POST …/cloud-integration/test` (admin; AssumeRole of every plan role — default and each profile's, never an apply role — always `200 {ok, results: [{target, state_backend, inherited, role_arn, region, ok, assumed_role \| error}]}`) + `GET …/cloud-integration/aws-setup` (the IAM documents, §10.3: issuer, audience, an OIDC provider ARN per account, a trust policy per role with tier and phase pinned, the state profile's permission templates, warnings) |
| Notifications | targets: `GET/POST/PATCH/DELETE /stacks/{id}/notifications` and `/environments/{id}/notifications`, plus `…/{tid}/test`; your in-app feed: `GET /notifications` (each with `run_state` and `resolved`), `GET /notifications/unread-count` (`{unread}`, resolved ones excluded), `POST /notifications/read` (`{ids?}`: no `ids` marks all of them read, `[]` marks none), `DELETE /notifications/{nid}`, `DELETE /notifications` |
| Service accounts | `GET/POST /service-accounts`, `GET/POST /service-accounts/{id}/tokens`, `DELETE /service-accounts/{id}/tokens/{tid}` (instance admin) |
| Users & tiers | `GET /users` (admin), `PATCH /users/{id}` (admin), `GET /users/mentionable`, `GET/POST /tiers`, `PATCH/DELETE /tiers/{id}` ([Roles, tiers & spaces](guide/access.md)) |
| Audit | `GET /audit` (filters; each event with `actor_label` and `target_label`; `target_kind=environment&target_id=` includes that environment's runs), `GET /audit/export` (CSV, streamed, with a `target_label` column) — both admin-only |
| Webhooks | `POST /webhooks/github` |
| GitHub | connections: `GET/POST /github/apps`, `POST /github/apps/registration` (`replace_app_id`: the new App replaces this connection's deleted one and keeps its stacks), `POST /github/apps/{id}/sync`, `PATCH/DELETE /github/apps/{id}` (admin, except the list); import: `GET /github/apps/{id}/repositories`, `POST /github/apps/{id}/detect`, `POST /github/apps/{id}/import` (writer) — SPECS §18.2, §18.7 |
| OIDC issuer | outside `/api/v1`: `GET /.well-known/openid-configuration`, `GET /oidc/jwks`; signing keys (admin): `GET /oidc/keys`, `POST /oidc/keys/rotate` |
| Workers | `GET/POST /worker-pools`, `PATCH/DELETE /worker-pools/{id}` (`labels` editable — the pool's workers relabelled at once; an incomplete on-demand config is a 422 with one `errors[]` entry per missing field), `POST /worker-pools/{id}/token` (rotate the pool token, shown once), `POST /worker-pools/{id}/wakeup-probe`, `GET /worker-pools/{id}/launches` (recent on-demand launches, `limit` ≤ 200; `error` the failure reason, `last_wakeup_error` the last wake-up's failure) (admin), `GET /workers` (`launch_id` set on a one-shot worker), `GET /queue` (blocking reasons, incl. `launching` / `launch_failed` with `launch_error` for on-demand pools), `GET/POST /workers/{id}/diagnostics` (admin) |
| Observability | `GET /health` (`env` — `production` on a production API —, workers with their `pool_id` and, on a one-shot worker, `launch_id`), `GET /logs` (admin); outside `/api/v1`: `GET /healthz`, `GET /metrics` |
| WebSocket | `GET /api/v1/ws` — live run/environment/rollout/bulk plan updates, your own notification feed, and (admin) a pool's on-demand launches (`pool:<id>` → `launch_event`) |

## See also

- [Roles, tiers & spaces](guide/access.md) · [Runs & approvals](guide/runs-and-approvals.md) · [Workers & scaling](guide/workers-and-scaling.md)
- [SPECS](SPECS.md)
