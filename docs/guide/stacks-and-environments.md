# Stacks & environments

A **stack** is a template (a Git repo + a folder + a tool); an **environment** is an executable instance of that template with its own state, variables and protections. This page shows how to define both via the API.

## The mental model: template vs instance

| | **Stack** | **Environment** |
|---|---|---|
| Is | the template (code) | an instance (a deployable target) |
| Holds | `repo_url`, `project_root`, `tool`, `tool_version`, repo auth | `tier`, `branch`, state, variables, protections, labels |
| Runs? | never | a run always belongs to an environment |

A stack carries **no branch, no state, no autodeploy** — all of that lives on the environment. See [Concepts §2](../CONCEPTS.md).

## Defining a stack

A stack points at a Git repo, a subfolder within it (`project_root`, default `.`), and the IaC tool. Repo auth is one of `none`, `github_app`, `token`, or `deploy_key`.

!!! tip "Your code is on GitHub?"
    [Connect GitHub](connecting-github.md) instead: Stackd finds the stacks and environments your repository already holds, and there is no token to manage.

```bash
STACK=$(curl -s -X POST localhost:8000/api/v1/stacks \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"core-network","repo_url":"https://github.com/acme/infra.git",
       "project_root":"network","tool":"opentofu","tool_version":"1.12.0"}' | jq -r .id)
```

!!! tip "One repo, several stacks"
    A single repo can host many stacks by giving each a distinct `project_root` (e.g. `network`, `db`, `app`). One GitHub webhook per repo (`POST /api/v1/webhooks/github`) serves them all, but each stack holds **its own** HMAC secret (`webhook_secret`, write-only, set with `PATCH /api/v1/stacks/{id}` or in the stack's **Settings → General**): a delivery acts only on the stacks of that repo whose secret verifies its signature, so give the stacks fed by one webhook the same secret. On a push or a pull request, the API then picks the environments tracking the pushed (or base) branch and triggers a run only when the change touches the stack's `project_root` or one of its `trigger_paths` (below). See [SPECS §3.1](../SPECS.md).

### Trigger paths: code shared outside the project root

In a monorepo a stack usually depends on code outside its folder — local modules reached through `../../modules/x`, shared configuration files. List them in `trigger_paths` (stack **Settings → General**, one per line, or the API): glob patterns relative to the **repository root**. A push that touches one of them concerns the stack exactly like a change under its `project_root`: it triggers a run on every environment of the stack that tracks the branch, and it counts for staleness. (`autodeploy` does not decide whether a run starts, only whether a clean plan is applied without a human.) A pull request is filtered the same way: it [plans](runs-and-approvals.md#proposed-runs-from-a-pr) only the stacks it concerns.

```bash
curl -s -X PATCH localhost:8000/api/v1/stacks/$STACK \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"trigger_paths":["modules/vpc","modules/shared/**","config/*.hcl"]}'
```

- `*` matches within one folder level, `**` (as a whole segment) any number of levels: `modules/**`, `**/*.tf`.
- A pattern that names a folder covers everything in it: `modules/vpc` is the same as `modules/vpc/**`.
- A renamed file counts by both its old and its new path.
- At most 32 patterns; each relative (no leading `/`, no `..`). `null` or `[]` clears the list.

The worker still clones the whole repository; trigger paths only decide which changes concern the stack.

!!! note "Redelivering a GitHub webhook"
    Each delivery is acted on once: the API remembers its `X-GitHub-Delivery` id for **5 minutes**. A delivery GitHub sends again within that window — including **Redeliver** in the repo's webhook settings, which reuses the id — gets a `200` with `"duplicate": true` and does nothing. Past 5 minutes a Redeliver is processed again; a delivery that failed (5xx) can be redelivered at once. A request without the `X-GitHub-Delivery` header is refused (`400`). See [SPECS §13](../SPECS.md).

### Private repositories and private modules

`repo_auth_kind` picks how Stackd reaches a private repository; the credential goes in `repo_secret`. It is **write-only**: encrypted at rest, never returned (the stack only shows `has_repo_secret`), never in a [configuration export](backup-restore.md). Set it at creation or with `PATCH /api/v1/stacks/{id}`, or in the stack's **Settings → General**; to rotate it, write the new value.

| `repo_auth_kind` | `repo_url` | `repo_secret` |
|---|---|---|
| `none` | any | — |
| `github_app` | `https://github.com/org/repo` | — ([connect GitHub](connecting-github.md) once; Stackd makes a one-hour token per job) |
| `token` | `https://…` | an access token, read-only — plus write access to pull requests and commit statuses for [plans shown on GitHub](runs-and-approvals.md#proposed-runs-from-a-pr) |
| `deploy_key` | `git@host:org/repo.git` or `ssh://git@host/org/repo.git` | an SSH **private** key without a passphrase |

The same credential serves the **private modules** of that repository: `init` downloads modules with it, so a module source such as `git@github.com:acme/infra.git//modules/vpc?ref=v1.4.0` or `git::https://github.com/acme/infra.git//modules/vpc?ref=v1.4.0` resolves on the worker as it does on your machine — no SSH key or git credentials to bake into the runner image. Only `init` gets the credential: no hook (platform or repo) and no other tofu command does.

- **Token** — sent with every module URL on the repository's own host (`https://host/…`, and `git@host:…` / `ssh://git@host/…` rewritten to HTTPS), never to another host. A module on another host goes anonymously. The worker writes the token nowhere on disk, and masks it in the logs.
- **Deploy key** — git uses that key only, for the clone and for `init`. It reaches whatever the key is granted: on GitHub and GitLab a deploy key belongs to **one** repository, so modules from another private repository need that repository to accept the key too (GitLab can enable one deploy key on several projects; on GitHub, use a machine user's key or a token instead).

Add a deploy key:

```bash
ssh-keygen -t ed25519 -N '' -C stackd-core-network -f stackd_deploy_key   # no passphrase
```

1. Register the **public** half (`stackd_deploy_key.pub`) on the repository, **read-only**:
    - GitHub: *Settings → Deploy keys → Add deploy key*, leave *Allow write access* unchecked.
    - GitLab: *Settings → Repository → Deploy keys → Add new key*, leave *Grant write permissions to this key* unchecked.
2. Give Stackd the **private** half (`stackd_deploy_key`):

    ```bash
    curl -s -X PATCH localhost:8000/api/v1/stacks/$STACK \
      -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
      -d "$(jq -n --rawfile key stackd_deploy_key \
            '{repo_url:"git@github.com:acme/infra.git", repo_auth_kind:"deploy_key", repo_secret:$key}')"
    ```

    or paste it in **Settings → General** (the *Deploy key* field keeps its line breaks).
3. Delete the private key file from your machine, then [validate the repo](#validating-the-repo).

Stackd refuses (`422`) a key with a passphrase, a public key, a key on an `https://` URL, and switching between `token` and `deploy_key` without the new credential. The worker trusts an SSH host key on first contact (`StrictHostKeyChecking=accept-new`).

!!! warning "Pull requests and the credential"
    A [proposed run](runs-and-approvals.md) keeps the repo credential, to clone the pull request and download its modules. The pull request picks the module sources, so it can read whatever the credential can: keep it **read-only** and scoped to the repositories the stack needs.

### Validating the repo

Before creating environments, check that Stackd can reach the repo with the configured auth:

```bash
curl -s -X POST localhost:8000/api/v1/stacks/$STACK/check-repo \
  -H "Authorization: Bearer $TOKEN"
```

## Defining environments

Each environment is an instance of the stack. The same code runs against physically separate state and variables.

```bash
# dev — permissive
curl -s -X POST localhost:8000/api/v1/stacks/$STACK/environments \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"dev","tier":"dev","branch":"main"}'

# prod — protected, second pair of eyes
curl -s -X POST localhost:8000/api/v1/stacks/$STACK/environments \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"prod","tier":"prod","branch":"main",
       "protected":true,"require_second_pair_of_eyes":true}'
```

### Fields that matter

- **`tier`** (a configurable catalog, e.g. `dev`/`staging`/`prod`/`qa`, listed by `GET /api/v1/tiers`) — carries apply/destroy permissions: `can_apply` requires `env.tier ∈ user.allowed_tiers`. The tier must exist in the catalog (`422 Unknown tier` otherwise). See [Roles, tiers & spaces](access.md#tiers).
- **`branch`** — the branch this environment tracks for staleness and webhook-driven runs.
- **`autodeploy`** — confirm a clean plan without a human (default `false`). See [Runs & approvals](runs-and-approvals.md#autodeploy-checks).
- **`protected`** — forces confirmation (never autodeploys: `autodeploy` is forced off) and four-eyes; it is **not** the access control (that is `tier`).
- **`require_second_pair_of_eyes`** — four-eyes alone: the person who triggered a run cannot confirm it, and the environment may still autodeploy (already implied on a tier flagged `requires_four_eyes`, like the seeded `prod`, and on a `protected` environment; useful on staging).
- **`managed_state`** (default `true`) — when true, Terraform talks to Stackd's HTTP backend (state bytes in S3) and the repo must declare **no** `backend` block: the worker adds `backend "http" {}` itself. Set `false` to keep your own `backend "s3"`. See [Concepts §8](../CONCEPTS.md#8-managed-state-s3-behind-an-http-backend).
- **`allow_mock_apply`** — allow applying a run that consumed mock outputs (default `false`). See [Dependencies & mocks](dependencies-and-mocks.md).
- **`allow_fallback_apply`** — allow applying a run whose external secret came from a fallback (default `false`). See [External secret sources](external-secrets.md#fallback-blocks-apply-by-default).
- **`drift_check_enabled`** — include the environment in the periodic drift check (default `true`). See [Drift detection](drift.md).
- **`locked`** — freeze the environment (default `false`): while it is on, no run of it starts and no drift check is queued. Runs can still be triggered; they wait in the queue until you unlock, and a job already running goes on. Set it with `PATCH /api/v1/environments/{id}` (`{"locked": true}`) or with **Lock this environment** in the environment's **Settings → Protections**.
- **`var_files`** — the repo's own tfvars files for this environment, relative to the project root, passed in order as `-var-file=`; Stackd's variables still win over them. See [Variables](variables.md#the-repos-own-tfvars-files).
- **`labels`** — JSON tags: a run is only claimed by a worker of the stack's own space whose labels contain all of them (see [Workers & scaling](workers-and-scaling.md#dedicate-a-pool-with-labels): its pool's labels plus its own `STACKD_WORKER_LABELS`); with the stack's labels they also select variable sets (see [Variables](variables.md)).

!!! warning "Why not Terraform workspaces"
    Workspaces share code, backend and credentials and only suffix the state key — easy to target the wrong one. A Stackd environment is **physically isolated**: its own state, variables, protections and worker pool.

### Refreshing the tracked head

Staleness compares the commit of the last finished tracked run (every run is pinned to the commit it planned) to the branch head. `head_sha` updates via the push webhook or the 15-min `git ls-remote` polling; force it manually (audited `environment.head_refreshed`):

```bash
curl -s -X POST localhost:8000/api/v1/environments/$ENV/refresh-head \
  -H "Authorization: Bearer $TOKEN"
```

`GET /api/v1/environments/{id}` then exposes `head_sha`, `commits_ahead`, `affects_project_root` and `stale` (`affects_project_root`, when known, means the commits ahead touch the stack — its `project_root` or its `trigger_paths`). An environment with nothing applied yet is never `stale`. Changing an environment's `branch` clears its recorded head until the next poll, and a push that deletes the branch clears it too. See [SPECS §9.6](../SPECS.md).

## Deleting a stack or an environment

`DELETE /api/v1/stacks/{id}` and `DELETE /api/v1/environments/{id}` are **refused with `409 Active
run`** while one of the environments involved has a run in an active state (`preparing` through
`applying`, or a command `running`); the problem body names the `run_id`. Cancel or discard it, or
let it finish, then retry. Queued runs are deleted with their environment. They are also refused
with **`409 Active rollout`** (naming the `rollout_id`) while an environment involved belongs to a
[rollout](runs-and-approvals.md#rollouts) in progress: cancel the rollout, or let it end, first.

The deletion also removes, in the same transaction and each audited with the reason
(`stack_deleted` or `environment_deleted`), everything that points at the stack or its
environments:

- variable-set attachments (`variable_set.detached`) — the set itself stays;
- platform hooks (`hook.deleted`);
- notification targets (`notification_target.deleted`).

An attach racing the deletion either fails with `404` or is removed with the rest: no orphan is
left behind.

## Cloning an environment across stacks

To stand up a new environment (a new region, a new stage) in several stacks of a space at once,
declare it **once**, modelled on the environment each stack already has under a reference name. In
the UI: **New environment from…** (on the overview, or an environment's **More** menu), which
shows a review before anything is created. Over the API:

```bash
curl -s -X POST localhost:8000/api/v1/spaces/$SPACE/environment-clones \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"reference_name":"prod","name":"prod-euw3",
       "overrides":{"labels":{"region":"eu-west-3"}},"dry_run":true}'
```

- **Targets**: every stack of the space that has a `reference_name` environment, or only
  `stack_ids`. A target stack without the reference, or already holding `name`, is refused (`422`).
- **`overrides`**: `tier`, `branch`, `labels` (merged onto the reference's, yours win per key),
  `autodeploy`, `protected`, `require_second_pair_of_eyes`, `drift_check_enabled`. Omit a key to keep
  the reference's value; `null` is refused.
- **`dry_run: true`** computes and validates everything, then rolls back: the response is the preview.
- **All or nothing**, in one transaction, every created item audited (`environment.created` with
  `cloned_from`, then one `environment.cloned` summary).

What a new environment takes from its reference: its settings (tier, branch, protections,
`autodeploy`, `managed_state`, `drift_check_enabled`, `var_files`, labels, position), its non-sensitive
env-level variables, its external secret references, its variable-set attachments, its platform
hooks, its notification targets and its dependency edges (re-wired to the new environments when both
ends are cloned). It never takes `allow_mock_apply`/`allow_fallback_apply` (always `false`), nor
a reference with `managed_state=false` (`422`: it would share the reference's state). **Sensitive
values are not copied**: the response lists them in `missing_secrets` (and what else needs a hand —
a static secret fallback, the cloud integration unless `copy_cloud_integration`, an admin-only
option — in `to_configure`). While anything is left to fill, the new environment is created with
`autodeploy` off. The response also lists `not_copied` items (an env value a newly selected label
set should provide) and `warnings` (an edge still wired to the old region's upstream, a changed
tier) — review them before applying. `var_files` are copied **as they are**: a clone of `prod` still
reads `envs/prod.tfvars` until you point it at its own file
([Variables](variables.md#the-repos-own-tfvars-files)). See [SPECS §21.2](../SPECS.md).

To then plan and apply the new environments in dependency order under one approval, start a
[rollout](runs-and-approvals.md#rollouts).

## See also

- [Variables](variables.md) — variable sets, resolution and sensitive values
- [Runs & approvals](runs-and-approvals.md) — triggering plans and confirming applies
- [Roles, tiers & spaces](access.md) — who can do what, and where
- [Drift detection](drift.md) — finding changes made to the infrastructure by hand
- [Concepts](../CONCEPTS.md) — the full mental model
- [SPECS](../SPECS.md) — data model and API reference
