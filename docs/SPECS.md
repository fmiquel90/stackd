# SPECS.md — Detailed technical specifications

> Companion to PLAN.md. Specifies: **Google OIDC auth**, **data model (stacks → environments, variable sets)**, **state machine**, **logs**, **audit**, **hooks**, **worker protocol**, **S3 state via HTTP backend**, **dependencies + mock outputs**, **dynamic cloud credentials via OIDC**.

---

## 1. General conventions

- IDs: UUIDv7. **PostgreSQL 18** provides a native `uuidv7()` → `DEFAULT uuidv7()` on the DB side (temporal ordering of indexes preserved); application-side generation remains possible to fix the ID before insert, never `gen_random_uuid()` (UUIDv4 is non-monotonic).
- Timestamps: `timestamptz` UTC, `_at` suffix.
- REST API: JSON, `/api/v1` (humans), `/worker/v1` (agents). Errors per RFC 9457: `detail`, when present, is always a string (a structured value is rendered as JSON text); a validation failure is a 422 whose `errors[]` holds one entry per field (`loc` = `["body", "<field>"]`, `msg`), the rules a route checks itself included.
- **Names** (`app/names.py`): a **stack**, an **environment** (create, clone §21.2) and a tier (§2.4) are named by the same slug rule — `^[a-z0-9][a-z0-9-]*$`, at most 63 characters (no `:`, the OIDC `sub` delimiter §10.2, no `/`, no whitespace). A **variable** name is a Terraform identifier — `^[A-Za-z_][A-Za-z0-9_-]*$` — whatever its kind (it becomes `TF_VAR_<name>` or an env var name). Checked on what a request writes: a create, or a `PATCH` that **changes** the name; a row that predates a rule keeps its name, and resending it unchanged (the front sends the whole form) is not refused. An import (§22) restores names as exported.
- Secrets at rest: AES-256-GCM, master key `STACKD_ENCRYPTION_KEY`. **Random 96-bit nonce per encryption**, stored with the ciphertext (`nonce || ciphertext || tag`) — never reuse a nonce with the same key (loss of GCM confidentiality).
- Terraform/OpenTofu: invoked exclusively via CLI by the worker.

---

## 2. Authentication — Google OIDC

### 2.1 Flow

Authorization Code + PKCE, the API is the confidential client:

```
1. Front  → GET /api/v1/auth/google/start  (state + nonce + verifier in signed session)
2. Front  → redirect to accounts.google.com (scopes: openid email profile)
3. Google → /api/v1/auth/google/callback?code&state
4. API    → exchange code+verifier, validate the id_token (JWKS, iss, aud, exp, nonce)
5. API    → admission: email_verified == true, hd ∈ STACKD_ALLOWED_DOMAINS → otherwise 403
            (fail closed: an empty list admits nobody, never "any Google account")
6. API    → upsert User on google_sub (stable, unlike the email)
7. API    → session: access JWT 15 min (front memory, never in browser storage)
            + refresh httpOnly 14 d, persisted in `refresh_tokens` (§2.5) with
            rotation and reuse detection → family revocation
8. Front  → POST /api/v1/auth/refresh (the callback only sets the cookies and redirects to the
            SPA: the access token comes from this first refresh), then GET /api/v1/auth/me
```

**CSRF**: the access token travels in the `Authorization: Bearer` header (no CSRF risk on API calls). The refresh relies on an httpOnly cookie → `/auth/refresh` and `/auth/logout` require `SameSite=Strict` **and** a double-submit CSRF token (the only pair of cookie-bound endpoints). Refresh cookie `stackd_refresh`: httpOnly, `Path=/api/v1/auth`; CSRF cookie `stackd_csrf`: readable by JS (`Path=/`, so the SPA can echo it in `X-CSRF-Token` on boot); both `SameSite=Strict`, `Secure` when `STACKD_ENV=production`.

**Allowlist required**: `STACKD_ALLOWED_DOMAINS` (comma-separated Workspace domains) is the only
admission gate, so an empty list admits no Google login, and a production API refuses to start
without at least one domain (§13). There is no "any Google account" mode: a personal account has no
`hd` claim and is never admitted. Dev login (`STACKD_DEV_AUTH`, never in production) ignores it.

Bootstrap: the first user of an allowed domain = `admin`, subsequent ones = `reader` — or, when `STACKD_BOOTSTRAP_ADMIN_EMAILS` is set (recommended in production), exactly the listed emails become `admin` at their first sign-in and everyone else `reader` (no first-come admin seat). No local auth; internal `AuthProvider` interface for other IdPs later. Login/logout/denial → `audit_events`.

### 2.2 Table `users`

```
id uuid PK, google_sub text unique, email text, display_name, avatar_url,
role enum(admin|approver|writer|reader),    -- global capabilities (§2.3)
kind enum(human|service) default 'human',   -- §23: a service account (API tokens, never decides);
                                            --   google_sub is NULL for it, required for a human
allowed_tiers text[] not null default '{}',  -- set of tiers where the user can confirm an apply (§2.4)
can_destroy bool default false,             -- right to trigger/confirm a destroy run (§2.4)
disabled bool, last_login_at,
onboarded_at timestamptz nullable,          -- first-login walkthrough seen (POST /auth/me/onboarded)
created_at
```

### 2.3 Roles (global capabilities)

The `role` carries what a user can do **in nature** (read, manage config, administer). *Which environments* they can apply to comes from the tier (§2.4), not the role.

| Action | reader | writer | approver | admin |
|---|---|---|---|---|
| View stacks/runs/logs | ✅ | ✅ | ✅ | ✅ |
| View and export the audit log (§6.4) | | | | ✅ |
| Trigger a plan (any env) | | ✅ | ✅ | ✅ |
| Confirm an apply | | | ✅ | ✅ | ← **subject to the tier (§2.4)** |
| Manage stacks/envs/variables/variable sets/hooks | | ✅ | ✅ | ✅ |
| Workers, force-unlock, roles, cloud integrations, settings | | | | ✅ |

Triggering a plan ≠ confirming: any writer+ can **prepare** a plan on any env (a plan changes nothing), prod included. Only the **confirmation** of the apply is guarded by the tier — which lets a writer build a prod plan that an authorized approver will confirm.

### 2.4 Per-environment permissions — tier & destroy

The "apply everywhere except prod" need depends on the targeted environment, not just on the user. We express it through a **tier** on the environment and a **set of allowed tiers** on the user, rather than through a full policy system (sufficient for the vast majority of orgs; a full OPA-style policy engine remains Phase 7).

> **Per-space RBAC (Phase F).** `users.role`/`allowed_tiers`/`can_destroy` are **instance defaults**. The effective permission is the caller's `space_memberships` row for the resource's space when present (`UNIQUE (space_id, user_id)`; columns `role`, `allowed_tiers text[]`, `can_destroy`). Every list/get/mutate resolves the space from the resource (stack→space, env→stack→space, run→env→…) and requires membership; an **instance admin** reaches every space. List endpoints are filtered to the caller's accessible spaces. `can_apply(user, env, membership)` uses the *effective* role/tiers/can_destroy. A migration backfills one membership per existing user × existing space (no behaviour change); a newly-provisioned user is enrolled into every existing space with their instance defaults. Space listing/creation + membership management live under `/api/v1/spaces` (create = instance admin; member management — `GET|PUT /spaces/{id}/members`, `DELETE /spaces/{id}/members/{user_id}` — = space admin or instance admin). Per-stack grants and the OPA engine stay Phase 7.
> A create request naming an explicit `space_id` that does not exist gets **404** (after the membership gate, so a non-member still gets 403).
> **Residual (Phase F)**: `GET /api/v1/audit` (and its CSV export) stays instance-wide and is
> **admin-only** — audit rows carry no `space_id` (proper scoping needs a denormalization
> migration). The WS `run:`/`environment:` subscriptions are membership-gated like the REST routes
> (§5.3, §17.2); everything that returns config/secret/output data is membership-gated.

> **Set-based, not linear** (evolved from the original MVP design): tiers are a **configurable catalog** (`tiers` table — `name` unique, `requires_four_eyes`, `repo_hooks_at_apply` (§8.3), `position`), not a fixed `dev<staging<prod` enum, and a user carries a **set** of allowed tiers, not a single ceiling. This expresses custom tiers (`qa`, `preprod`, `sandbox`) and **non-contiguous** grants (e.g. `dev`+`prod` but not `staging`) that the old linear ceiling could not.

- `environments.tier` text — references `tiers.name` (validated against the catalog on env create/update). No ordering.
- `users.allowed_tiers` text[] — the set of tiers where the user can **confirm an apply**. Empty = none (can read and plan, never apply). Each entry is validated against the catalog (**422** `Unknown tier`), as is a space membership's `allowed_tiers`; deleting a tier — refused (409 `Tier in use`) while an environment still references it — strips it from every user's set and every space membership's and removes the variable-set attachments to it (§3.4, audited `variable_set.detached`, reason `tier_deleted`) — no FK on the array nor on the attachment target, so this is enforced in app code.
- Apply rule: `confirm` allowed iff `role ∈ {approver, admin}` **AND** `env.tier ∈ allowed_tiers` (set membership). Example: an approver with `{dev, staging}` confirms in dev/staging, denied in prod (the dev persona Bob holds that set but is a `writer`: he confirms nowhere, DEV §3); Alice `{dev, staging, prod}` confirms everywhere; a user `{dev, prod}` skips staging.
- `users.can_destroy` — a run `type=destroy` (trigger AND confirm) requires `can_destroy=true` **in addition** to the tier rule. A destruction is more dangerous than an apply: a distinct, explicit right.

**Relationship with `protected`**: we **decouple** sensitivity and access right. `environments.protected` carries only its own effects — forcing confirmation (no autodeploy) and enabling 4-eyes; *who* can confirm comes from the tier set. An env can be `tier=prod` without being `protected` and vice versa. "Forcing confirmation" means a **named human decides** to apply: an approver typing a confirm on the run, or — for an environment rollout (§21.5) — an approver who approved that rollout with this environment in it, under four-eyes against its creator. A rollout's approval only ever confirms a plan that creates resources in an environment never applied before; it is never `autodeploy`.

**4-eyes / tier consistency**: a tier with `requires_four_eyes=true` (seeded on `prod`; was hardcoded to the prod tier, now a per-tier flag) forces self-confirmation off by default (the triggerer ≠ the confirmer), as do a `protected` env and the per-env `require_second_pair_of_eyes`. The check **fails closed**: if an env points at a tier that no longer exists in the catalog, four-eyes is required rather than silently dropped.

**Scope of 4-eyes**: the "triggerer ≠ confirmer" rule only bites on runs with a **human** triggerer (`triggered_by=manual`, or `triggered_by=rollout` whose `trigger_user_id` is the rollout's creator, §21.3; `trigger_user_id` set). For a rollout, the rule also holds between its **creator and its approver** — at the approval, and again at each auto-confirmation (§21.5, §21.6). A run with no human at its origin (`webhook`, `dependency`) has no `trigger_user_id`: any confirmer authorized at the tier can confirm it (there is no one to oppose). This is not a bypass — the access guard remains the tier (`can_apply`); 4-eyes only prevents *the same person* from triggering **and** confirming.

**Double-lock boundary**: when workload OIDC is active (§10), the apply restriction must **also** live in the AWS trust policy (`sub` claim filtered on `run:<tier>:*:apply`), not only in Stackd — otherwise bypassing the API bypasses the control. Both layers express the same rule; the `tier` **name** feeds the token's `sub` (§10.2). Tier names are charset-constrained (`^[a-z0-9][a-z0-9-]*$`, no `:`/whitespace) precisely so a crafted name can't alias another tier's `sub` segment.

Per-env option `require_second_pair_of_eyes`: the triggerer cannot confirm (forces 4-eyes on a tier that does not itself require it, without `protected`'s ban on autodeploy).

### 2.5 Table `refresh_tokens`

Rotation with reuse detection (§2.1, step 7) requires persisting refresh tokens by **family**:

```sql
refresh_tokens (
  id uuid PK,                          -- = jti of the refresh JWT
  user_id FK,
  family_id uuid,                      -- one family per login; revoked as a block on reuse
  parent_id uuid nullable,             -- token this one is derived from (rotation chain)
  token_hash text,                     -- SHA-256 of the token (never the token in clear)
  used_at timestamptz nullable,        -- set on rotation; a 2nd use = reuse detected
  revoked_at timestamptz nullable,
  expires_at, created_at,
  UNIQUE (token_hash)
)
```

On each `/auth/refresh`: the presented token must exist, not be revoked, not be expired, `used_at IS NULL`. The row is read `FOR UPDATE`, so two refreshes presenting the same token serialize. We mark it `used_at`, issue a new token (same `family_id`, `parent_id = id`). If a token already `used_at` is presented again → **reuse**: revocation of the whole family + `audit auth.refresh_reuse_detected` — **except within the grace window** `STACKD_REFRESH_REUSE_GRACE_SECONDS` (default 30) after its rotation: the browser's tabs share one refresh cookie, so a second tab whose refresh left before the first one's rotated cookie landed presents the parent. That presentation gets a fresh access token for the same user and **no cookie** (the browser already holds the child): the family is neither revoked nor forked, and a stolen token presented in the window gains no refresh token — its holder's next presentation, past the window, is caught as reuse. Purge of expired families as a periodic task (§7.5).

---

## 3. Data model

### 3.0 `spaces` — the root container

First level of the hierarchy (breadcrumb `space / stack / env / run`, DESIGN §4) and parent of `stacks`, `variable_sets`, `worker_pools`, `secret_sources`. The bootstrap seed (`app.seed`, with the default tier catalog) creates a `default` space — and, outside production (`STACKD_ENV` ≠ `production`), a `demo` space used by the dev demo data (DEV §7); the default tier catalog is seeded into an **empty** catalog only, so re-running the bootstrap (every upgrade) never re-creates a tier an admin deleted; a create request without `space_id` lands in `default`. **Per-space RBAC** shipped in Phase F (§2.4): `space_memberships`, `GET|POST /api/v1/spaces` (create = instance admin, who becomes the new space's first `admin` member) and member management. Space rename/delete and Google group mapping are not exposed; per-stack grants and OPA stay Phase 7. All `space_id` FKs point to a space from Phase 1.

```sql
spaces (
  id uuid PK,
  name text unique,                 -- 'default' at MVP
  description text,
  aws_profiles jsonb default '{}',  -- the named AWS profiles its environments inherit (§10.6):
                                    --   {name: {plan_role_arn, apply_role_arn, region|null}}
  created_at, updated_at
)
```

### 3.1 `stacks` — the template (repo + code)

```
id uuid PK, space_id FK, name text unique(space), description,
repo_url, repo_auth_kind enum(none|token|deploy_key|github_app), repo_secret_encrypted,
module_repos text[] not null default '{}', -- §18.2: github_app only, other repos of the account `init` reads
webhook_secret_encrypted bytea nullable,   -- §5/§9.6: HMAC secret of the incoming webhook
project_root text default '.',
trigger_paths text[] not null default '{}', -- §9.6: extra repo paths that concern the stack (globs)
tool enum(opentofu|terraform) default opentofu, tool_version text,
labels jsonb nullable,                     -- org/selection tags, matched by a variable set's selector (§3.4)
created_at, updated_at
```

> Neither branch, nor state, nor autodeploy: everything goes down into the environment.

> **Repository credential** (`repo_secret` in the API — write-only, AES-256-GCM in `repo_secret_encrypted`, never returned: the stack only says `has_repo_secret`, and the configuration export never carries it, §22):
>
> - `token` — an HTTPS access token (read-only is enough to run; §18.2 for post-back). A value that is an SSH private key is refused (422: use `deploy_key`).
> - `deploy_key` — an SSH **private** key, its public half registered as a read-only deploy key on the Git host. Accepted: OpenSSH format (what `ssh-keygen` writes), PEM RSA/EC, unencrypted PKCS#8; **no passphrase** (the agent never prompts) — an encrypted key, a public key or anything else is refused with 422, whose detail never quotes the value. Stored normalized (LF line endings, one trailing newline, which ssh requires). Only for an SSH `repo_url` (`ssh://…` or scp-like `user@host:path`): 422 otherwise, on create, on update (a URL moved to https while the key stays) and on import (§22).
> - `github_app` — no secret on the stack: the GitHub App connected for the account in `repo_url` (§18.2) mints a short-lived token for each use. Only for an `https://` URL on the configured GitHub host whose account has a connection serving the stack's space (422 otherwise). Switching a stack to it drops the stored `repo_secret`; supplying one with it is refused.
> - Switching a stack between `token` and `deploy_key` needs the new credential in the same request (422 otherwise: the stored one cannot serve the other kind); an import that switches it drops the stored one and reports it missing (§22). Rotation = writing a new value (`stack.updated`, the field name only in its context, §6.3).
> - Who uses it: the API's own git calls (`check-repo`, staleness `ls-remote` §9.6, input discovery clone §3.4 — a key goes to a `0600` file in a private temp dir for the duration of the git command, `GIT_SSH_COMMAND="ssh -i <file> -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new"`), and the job: the clone and `init`'s module downloads (§7.2, §7.4, §8.3) — never a hook. A deploy key is never sent to the VCS API (§18.2).

> **Incoming webhook & shared repo**: one repo can serve several stacks (distinct `project_root`). Since the GitHub/GitLab webhook is configured **per repo** with a unique secret, `webhook_secret_encrypted` is shared across these stacks (same value). On receipt (`POST /api/v1/webhooks/github`, §12), the API resolves the stacks whose `repo_url` matches the payload, verifies the HMAC against their common secret (a `github_app` stack: against its App's secret and that one only, §18.2), then filters environments by branch and by the paths that concern the stack (below, §9.6).

> **Paths that concern a stack** (`project_root` + `trigger_paths`): in a monorepo a stack also depends on code outside its folder — local modules (`../../modules/x`), shared configuration. `trigger_paths` lists extra **glob patterns, relative to the repository root**, that concern the stack in addition to `project_root`. A changed file concerns the stack when its path is under `project_root` (always true for `.`) **or** matches one of `trigger_paths`. That single predicate (`app/stacks/paths.py::touches_stack`) is the only answer to "does this change touch the stack": the push and pull request webhooks' run filter (§18.3) and the staleness level 2 (`affects_project_root`, §9.6) both go through it.
>
> - **Paths**: repo-root-relative POSIX paths, as the VCS reports them; matching is case-sensitive. A **rename** contributes both its old and its new path (a file moved out of the stack still concerns it); a deletion contributes its path.
> - **Glob syntax** (Python's `glob.translate`, `recursive`, hidden files included, `/` separator): `*` matches any run of characters within one path segment, `?` one character, `[abc]` / `[!abc]` a character class (an unclosed `[` is literal); `**` as a **whole segment** matches zero or more segments (`modules/**`, `**/*.tf`, `a/**/b.hcl` also matches `a/b.hcl`), anywhere else it is a plain `*`. Dotfiles are ordinary names (`*` matches `.terraform.lock.hcl`).
> - **Folders**: a pattern concerns a file when it matches the file's path **or one of its parent directories** — `modules/vpc` covers everything under that folder (same as `modules/vpc/**`), and `modules/*` covers every file anywhere under `modules/` (each lies under a direct child of it).
> - **Validation** (create, `PATCH`, import — 422 otherwise): at most 32 patterns of at most 256 characters; surrounding whitespace and trailing `/` are dropped and duplicates removed (first kept); a pattern is non-empty, relative (no leading `/`), uses `/` only (no `\`, no control character), and has no empty, `.` or `..` segment. `null` in a `PATCH` clears the list, like `[]`. Changing it is audited `stack.updated` (`fields` names `trigger_paths`, §6.2).
> - **Not a checkout filter**: the worker still clones the whole repository (a stack's code reaching `../../modules/x` needs it anyway); `trigger_paths` only decides which changes concern the stack.

### 3.2 `environments` — the executable instance

```
id uuid PK, stack_id FK, name text unique(stack),       -- dev, staging, prod
tier text references tiers.name ON DELETE RESTRICT,  -- §2.4: carries the apply/destroy
                                   --   permissions (catalog, not enum)
branch text,                       -- branch tracked by THIS env
autodeploy bool,                   -- forced false if protected (a rollout's approval is not
                                   --   autodeploy: §2.4, §21.5)
protected bool,                    -- §2.4: forces confirmation + 4-eyes (NOT the access control → tier)
require_second_pair_of_eyes bool,
managed_state bool default true,
allow_mock_apply bool default false,  -- §9.3: allow the apply of a run having consumed mocks
var_files text[] default '{}',        -- §3.4: the repo's own tfvars files, ordered, relative to
                                      --   the stack's project_root → `-var-file=` (migration 0037)
head_sha text nullable,               -- §9.6: known head of the tracked branch
head_updated_at timestamptz nullable,
commits_ahead int nullable,           -- nb of commits between last apply and head
affects_project_root bool nullable,   -- do the commits ahead touch the stack (project_root or
                                      --   trigger_paths, §3.1)? Name kept for API compatibility
locked bool default false,            -- no run of a locked env is claimed (§4.2); PATCH, writer
labels jsonb, position int,
created_at, updated_at
```

The external-secret (`allow_fallback_apply`, §15.5), unmanaged-backend (`backend_config_file`, `backend_config`, §11.3), drift (§19) and out-of-band state (`state_serial`, `out_of_band_*`, §19.7) columns are listed in their own sections.

Why not Terraform workspaces: weak isolation (shared code/backend/credentials, state suffix), easy targeting mistakes. A Stackd environment = physically separate state, variables and protections, its runs executed only by workers of its space's pools (§3.7) — a pool is dedicated to some environments by labels.

**Locking.** `locked` is set and cleared through `PATCH /environments/{id}` (`writer`), audited in `environment.updated` like any other field (§6.2). While it is set, no run of the environment is claimed: a queued plan or a confirmed apply waits until it is unlocked; a job already claimed goes on. Scheduled drift detection (§19) skips a locked environment. Not the Terraform state lock (§11.2).

**Deletion.** Deleting an environment — or a stack, which takes its environments with it — is refused with **409 `Active run`** (problem+json carrying `run_id`) while one of them has a run in an active state (§3.5): the cascade would remove that run outside `transition()` (§4.2) while a worker executes it — and with **409 `Active rollout`** (carrying `rollout_id`) while one is a member of a rollout in progress (§21.3). Queued runs go with their environment. Everything that targets what is deleted by `target_kind`/`target_id` (no FK) is removed in the same transaction, each removal audited with a `reason` (`stack_deleted` | `environment_deleted`): variable-set attachments (§3.4, `variable_set.detached`), platform hooks (§8.1, `hook.deleted`) and notification targets (`notification_target.deleted`). The deletion holds the stack/env rows `FOR UPDATE`; attaching one of these to a stack or an env locks that row `FOR KEY SHARE` until it commits, so an attach either waits and then finds no target (404) or commits first and is removed by the deletion — never an orphan.

### 3.3 `variables` — stack and environment level

```
id uuid PK,
stack_id FK nullable,              -- set for stack/env vars
environment_id FK nullable,        -- NULL = common to the stack; set = env override
variable_set_id FK nullable,       -- set for the vars of a set (§3.4)
kind enum(terraform|environment),  -- terraform → TF_VAR_/tfvars; environment → env var
name text, value text nullable, value_encrypted bytea nullable,
sensitive bool, hcl bool
-- + the external-secret reference columns (secret_source_id, secret_ref, fallback — §15.1)
-- CHECK: exactly one value source (value, value_encrypted or secret_source_id — §15.1)
-- CHECK: exactly one parent (variable_set_id XOR stack_id)
-- CHECK: environment_id IS NULL if variable_set_id is set
--         (a set variable is never scoped to an env: it is
--          the ATTACHMENT of the set that carries the targeting, §3.4)
-- Uniqueness: "parent" is not a column (stack_id OR variable_set_id) →
--   two partial unique indexes, not a single UNIQUE constraint:
--     UNIQUE (stack_id, COALESCE(environment_id,'00..0'::uuid), kind, name)
--       WHERE stack_id IS NOT NULL
--     UNIQUE (variable_set_id, kind, name)
--       WHERE variable_set_id IS NOT NULL
--   (COALESCE because NULL ≠ NULL in SQL: without it, two stack vars of the same name
--    with environment_id NULL would not trigger the intended conflict)
```

### 3.4 `variable_sets` — factored configuration

```sql
variable_sets (
  id uuid PK, space_id FK,
  name text unique(space),          -- e.g. common-aws, datadog, prod-credentials
  description text,
  auto_attach bool default false,   -- true = attached to all stacks of the space
  selector jsonb,                   -- {label: value} rule; attaches to any env whose effective
                                    --   labels (stack.labels + env.labels) match all entries.
                                    --   AND-equality only (NOT a policy engine — OPA is Phase 7)
  created_at, updated_at
)

variable_set_attachments (
  id uuid PK,
  variable_set_id FK,
  target_kind enum('stack','environment','tier'),
  target_id uuid,                   -- stack → all its envs; tier → all envs of that tier in the
                                    --   set's space (target_id = tiers.id); environment → this env only
                                    -- polymorphic (stack OR env) → no DB FK; integrity is app-enforced
  priority int default 0,           -- orders the sets among themselves at resolution
  UNIQUE (variable_set_id, target_kind, target_id)
)
```

**Final resolution of a variable at claim time** (from weakest to strongest):

```
1. variable sets that apply by rule      (auto_attach, or selector matching the env's
   effective labels) — weakest layer, ordered by name
2. variable sets attached to the tier    (all envs of the env's tier, by increasing priority)
3. variable sets attached to the stack   (by increasing priority)
4. variable sets attached to the env     (by increasing priority)
5. stack variables (environment_id NULL)
6. environment variables                 ← wins within this resolution (dependency inputs are laid
                                           over it at claim — "Effective precedence" below)
```

A set's **selector** (`{label: value}`) auto-attaches it to every environment whose effective labels (`stack.labels` + `env.labels`, env wins on conflict) contain all of its key=value pairs — equality AND-match, no operators (deliberately not the deferred OPA engine, PLAN §3, Phase 7). It sits at the same weakest layer as `auto_attach`; explicit attachments remain stronger.

**Attachments stay in the set's space.** Attaching to a `stack` or `environment` requires the target to belong to the variable set's space **and** the caller to be a `writer` there; otherwise it is refused with `400 Cross-space attachment` (`403` if the caller lacks write access on the target). A tier is a global catalog row (no space), so a `tier` attachment applies only to environments of that tier **inside the set's own space**. Resolution also ignores any explicit attachment whose set belongs to another space (defense in depth).

**No orphan attachments.** Since there is no FK, deleting a stack, an environment or a tier removes the attachments targeting it — for a stack, also those targeting its environments — in the deletion's transaction, each audited `variable_set.detached` (context `reason`: `stack_deleted` | `environment_deleted` | `tier_deleted`). An attach locks its stack/env/tier row `FOR KEY SHARE` against the deletion's `FOR UPDATE`.

At equal name and kind, the upper layer overrides. Two sources outside resolution are added at claim time: upstream outputs (`dependency:`) and mocks (`mock`) — see §9.

**Effective precedence — who wins on a name clash (what the claim payload does, §7.2).** "Environment variables always win" holds *within the resolution above* only. The claim then lays the dependency inputs over it, so the full order of a **terraform** variable, weakest to strongest, is:

```
1. environment-kind variable named TF_VAR_<name>   (any layer — tofu reads the process env last)
2. the resolution above, steps 1-6                 (terraform kind; the env variable wins there)
3. dependency input: the upstream's real output    (`dependency:<stack/env>`, §9.3)
4. dependency input: a mock                        (`mock` — only when there is no real output;
                                                     across two dependencies feeding the same
                                                     input, a mock is laid over a real value)
5. a winning layered variable flagged `hcl`        (written to `zzz_stackd.auto.tfvars`, which tofu
                                                     loads after `stackd.auto.tfvars.json` — and
                                                     passes after it when the env has var_files)
```

So **a dependency output beats an environment variable of the same name** (steps 3-4 over 2) — unless that variable is `hcl` (step 5): the JSON file gets the dependency's value, the HCL file the variable's, and tofu keeps the later file's. A missing upstream output with no mock, or a reference to a sensitive output (never propagated, invariant 7), injects nothing: the claim fails the run (`missing_upstream_output:…`, §9.3). With a cloud integration (§10.5), an environment-kind static AWS credential is dropped whatever its layer. Proposed runs — except drift runs, which plan an already applied commit (§19.2) — additionally get no sensitive variable (§13).

**What the next run injects — `GET /environments/{id}/resolved-variables`.** The env's Inputs view; it follows exactly the order above (it shares the claim's walk of the dependency inputs, `app/variables/effective.py`) and never runs the claim. It returns **every candidate**, overridden ones included: each layer's variable in the order applied (weakest first), then each dependency input in the claim's order. An entry:

| Field | Meaning |
|---|---|
| `name`, `injected_name` | the variable, and its injected name (`TF_VAR_<name>` for terraform kind and dependency inputs) |
| `kind` | `terraform` \| `environment` \| **`dependency`** (an upstream output or a mock) |
| `provenance` | `set:<name>` \| `stack` \| `env` \| `dependency:<stack/env>` \| `mock` — the words of `runs.variable_provenance` |
| `value` | a layer's value (a string; `***` when sensitive); a dependency input's JSON value (any JSON type) or the mock's; `null` when there is none |
| `sensitive`, `hcl` | the variable's flags; `sensitive: true` on a dependency input pointing at a sensitive output |
| `shadowed`, `shadowed_by` | `true` when the next run does not inject this entry; `shadowed_by` is the provenance of the entry injected instead (`oidc`: dropped for the cloud integration's credentials, §10.5) |
| `upstream`, `upstream_environment_id`, `output_name` | dependency inputs: the upstream `stack/env`, its id, the output read |
| `mock` | the upstream has no real value yet: the mock is injected |
| `missing` | neither a real value nor a mock — the next run fails at its claim |
| `error` | why the next run fails on this input: `missing_upstream_output` \| `sensitive_output` |

The fields after `value` are additive (absent from older APIs: read them as `false`/`null`). The entries a client shows as "injected" are those with `shadowed: false` and no `error`.

**Writing a resolved value to disk (Phase D).** Resolution order above is unchanged — this is purely *how* the winning value reaches terraform. A terraform var with the **`hcl`** flag and a value is written **verbatim** (`name = <raw value>`) to a generated `zzz_stackd.auto.tfvars` (HCL), so real HCL syntax (`{ a = "b" }`, `["a","b"]`, function calls, expressions) parses with its native type; it is **excluded** from `stackd.auto.tfvars.json` so it is never defined twice. Every other terraform var (plain strings, and the dependency outputs / mocks added at claim — already typed JSONB) goes to `stackd.auto.tfvars.json`. Both files auto-load. The claim payload carries the split (`tfvars_json` + `hcl_tfvars`); sensitive hcl values remain in the masking table (§5.1). The snapshot of **provenances** (`{"TF_VAR_region": "set:common-aws", "TF_VAR_cidr": "env", "TF_VAR_vpc_id": "dependency:network/prod", "TF_VAR_nlb_dns": "mock"}`) is frozen in `runs.variable_provenance` for audit and the UI badge (DESIGN.md §5.2: "inherited from…", "overridden here", `MOCK`). Deleting an attached set → 409 with the list of attachments (explicit detachment required).

**Repo variable files (`environments.var_files`, migration 0037).** For a repo that keeps one tfvars file per environment (`envs/prod.tfvars`, `prod.tfvars` next to a `prod.config`…), an environment lists the repo's own files, **ordered**: each a path relative to the stack's `project_root` (the directory tofu runs in — as `backend_config_file`, §11.3). Empty by default, and then nothing changes. Managed and unmanaged state alike (§11.3), on both runners (§7.4).

- **Validation** (create, `PATCH`, import §22, all 422): at most 16 entries; each 1–256 characters, no control character, not absolute, not listed twice; joined to the stack's `project_root` and normalized, it must not leave the repository — `../shared/prod.tfvars` is fine from `stacks/app`, not from `.`. `null` on a `PATCH` clears the list like `[]`. A change is audited `environment.updated` with the new list in its context (it is not secret). The check is lexical; the agent's is on the checkout (below).
- **Where they go.** The agent passes one `-var-file=<path>` per entry, in order, to each tofu command that reads variables and takes the flag: the **plan** of every plan job (tracked, proposed, destroy, drift §19) and the **`import` / `refresh`** command runs (§4.3, before the command's own args). Never to `init` (Stackd's own files, auto-loaded, are there as before), to the **apply of a saved plan** (§7.3: the plan carries every value, and a tool may refuse variables there), nor to the commands that read none (`show`, `output`, `state …`, `taint`, `validate`, `providers`, `force-unlock`).
- **A missing file fails the job early.** Before any hook or tofu step (and again right before the plan, the hooks having run), each entry must resolve — symlinks followed — to a regular file inside the checkout; otherwise the job fails (`job_failed`, phase `plan` or `command`) with an explicit error: `var file not found: 'envs/prod.tfvars' (environment 'prod', relative to the project root 'stacks/app')`, or `var file escapes the repository: …`. Not tofu's own message mid-run. The files are the run's commit's: a hook cannot generate one. A command run that reads no variables doesn't need them.
- **Stackd keeps winning.** tofu's own rule: a `-var-file` beats every auto-loaded file, so a repo file would override `stackd.auto.tfvars.json` / `zzz_stackd.auto.tfvars`. Whenever `var_files` is not empty, the agent therefore passes Stackd's two files **explicitly, after the repo's**: `-var-file=<repo 1> … -var-file=<repo n> -var-file=stackd.auto.tfvars.json [-var-file=zzz_stackd.auto.tfvars]` (the HCL file when the run has one). They stay auto-loaded too (same file, same values) and keep the §8.3 lifecycle: in the checkout only while that tofu command runs. The final precedence of a terraform variable, weakest to strongest:

  ```
  1. TF_VAR_<name> in the environment          (e.g. an environment-kind variable named so)
  2. the repo's terraform.tfvars(.json), then its *.auto.tfvars(.json), in lexical order
  3. var_files, in their order                   (a later file wins)
  4. Stackd's resolved terraform variables       (every layer of the resolution above, then the
     dependency inputs and mocks, §9.3)
  ```

  Without `var_files`, Stackd's files are only auto-loaded, as before: they sort after most repo `*.auto.tfvars` (`stackd.…`, `zzz_stackd.…`), not after every one.

- **Apply.** The saved plan carries the values the plan used, so the apply needs no repo file. A variable set **both** by a repo auto-loaded file (layer 2) **and** by a var file is the one case to avoid: at the apply only the auto-loaded value is given to the tool, which may refuse the saved plan as an input mismatch (§7.3; Terraform 1.14 applies the plan's value). Set such a variable in one place.

### 3.5 `runs`

```
id uuid PK, environment_id FK,
type enum(tracked|proposed|destroy|command), state enum (§4),
commit_sha,                          -- pinned by the plan job's report (§7.3) when the trigger gave
                                     -- none or a ref; the apply clones exactly this commit
commit_message, commit_author,       -- first line of the message, author name: reported by the
                                     -- worker with the plan's checked-out commit; null until then
command jsonb nullable,              -- command runs only: {name, args} (§4.3)
plan_options jsonb nullable,         -- targeted / replace plan (migration 0034): {targets: [addr],
                                     --   replace: [addr]}, only the non-empty keys; SQL NULL for a
                                     --   full plan. Set only by a human trigger (POST …/runs) of a
                                     --   tracked (targets, replace) or destroy (targets) run — never
                                     --   on a proposed, drift, cascade, promotion or rollout run.
                                     --   See "Targeted and replace plans" below
triggered_by enum(manual|webhook|dependency|api|schedule|rollout), trigger_user_id nullable,
                                     -- 'api' reserved, never set: a service account's runs (§23)
                                     -- are 'manual'; 'schedule' = drift runs (§19); 'rollout' = a
                                     -- member run of an environment rollout (§21, trigger_user_id
                                     -- = the rollout's creator)
confirmed_by_user_id nullable,       -- who approved the apply (core of the audit)
parent_run_id nullable, run_group_id nullable, worker_id nullable,
rollout_id nullable,                 -- §21: the environment rollout this run belongs to
bulk_plan_id nullable,               -- §24: the bulk plan this run belongs to (a `proposed` run)
plan_summary jsonb,                  -- {add, change, destroy, import, forget, …}: tofu's
                                     --   `change_summary` counters (§7.3) — `remove` reported as
                                     --   `destroy`; `import`; `forget` (OpenTofu's counter, or
                                     --   counted from the plan JSON: Terraform has none); any other
                                     --   counter a newer tool reports (Terraform's
                                     --   `action_invocation`, `action_fail`) kept under its name
check_results jsonb,                 -- hook check results, plan and apply jobs (§8.3):
                                     --   {results: every check (ok|warn|fail), each with its
                                     --    `stage`; checks: the warn/fail ones only (the field's
                                     --    meaning before `results` existed)}
resolved_inputs jsonb,               -- injected upstream outputs (non-sensitive)
used_mocks bool default false,       -- §9.3: at least one mock consumed
variable_provenance jsonb,           -- §3.4: provenance of each resolved variable
plan_artifact_key text nullable,     -- S3 key of the encrypted saved plan (§7.3/§11.3) the apply job
                                     -- applies; set by the plan job's upload, cleared by transition()
                                     -- on any terminal state (migration 0024)
claimed_at, confirmed_at, finished_at,
claimable_after timestamptz nullable,      -- §7.2: claim backoff — a run whose job could not be built
                                     --   for a transient reason is not offered before it (migration 0043)
claim_attempts int default 0,        -- §7.2: transient build failures since the last claim (grows the
                                     --   backoff); reset by a claim
cancel_requested_at timestamptz nullable,  -- §4.1: a user asked the worker to stop the executing run
                                     --   (migration 0032); the state itself only changes on `job_canceled`
unlisted_heartbeats smallint default 0,    -- §3.7/§7.1: consecutive heartbeats of the run's worker that
                                     --   did not list its job; reset when one does (migration 0047)
logs_archived_at timestamptz nullable,     -- §5.2: the run's logs are in S3 (migration 0031)
error nullable, created_at
```

The drift (§19), VCS (§18) and external-secret (§15.5) columns are listed in their own sections.

**Run relations (read-side, every run response).** Every endpoint returning a run — `GET /runs/{id}`, the run list of an environment (both views), the trigger/command/promote responses and confirm/discard/cancel — carries, besides the columns above (`claimed_at` and `confirmed_at` included), four derived fields computed at read time (`app/runs/relations.py`, a fixed number of queries per page, nothing stored):

| Field | Value |
|---|---|
| `ended_by_user_id` uuid \| null | the human who ended the run: the user actor of its `→ discarded` / `→ canceled` transition (`run_events`), or — a stop the worker carried out (§4.1), whose transition's actor is the worker — the user of its `run.cancel_requested` audit. `null` for any other run and for a system cancel |
| `triggered_run_ids` uuid[] | the runs whose `parent_run_id` is this run (a cascade's downstream runs, §9.2), oldest first — only those the caller may read (a cascade crosses spaces) |
| `blocked_by_run_id` uuid \| null | a `queued` run: the run holding its environment's single active slot (the `one_active_run_per_env` index below), which it waits behind; else `null` |
| `waiting_run_ids` uuid[] | the run holding the slot: the `queued` runs of its environment waiting behind it, oldest first (the claim's FIFO, §7.2); else `[]` |

A run's triggered runs are found by `CREATE INDEX ix_runs_parent_run_id ON runs (parent_run_id) WHERE parent_run_id IS NOT NULL` (migration 0054).

**Targeted and replace plans (`plan_options`).** `POST /environments/{id}/runs` accepts optional
`targets` and `replace` lists of resource addresses, passed to the plan as `-target=<addr>` /
`-replace=<addr>` (§7.2, §7.4). Validation (422 problem+json): each address non-empty, at most 512
characters, starting with a letter or `_`, within `[A-Za-z0-9_.-[]"/:@]` — so no whitespace, control
character, `=` or leading `-`; at most 50 per list, deduplicated (first kept); an empty list is no
option; `replace` on a `tracked` run only. Permissions are unchanged: triggering is a plan (writer+,
a destroy needs `can_destroy`), confirming goes through `can_apply` + four-eyes as usual. Decided
safety rules:

1. A run with plan options **never auto-confirms** — not on an autodeploy environment, not under a
   rollout's approval: it always stops at `unconfirmed` for a human (§4.2).
2. A **targeted** apply (`targets` non-empty) is **partial**: it does not reset drift to `in_sync`
   (§19.4), and it is never *the environment's applied commit*: not the source of a promotion
   (§9.7), not the `last_applied_sha` of git staleness (§9.6 — the env stays stale), not the commit a
   drift plan refreshes (§19.2) — each takes the last full apply.
   A replace-only plan plans the whole configuration: its apply counts as a full one. Outputs capture
   (§9.1, `tofu output` reads the whole state) and the cascade (§9.2) are unchanged.
3. The apply job applies the saved plan, which already carries the options: it never re-plans and
   gets no options (`plan_options` is null in an apply job's payload).

Concurrency — 1 active run per environment:

```sql
CREATE UNIQUE INDEX one_active_run_per_env ON runs (environment_id)
WHERE state IN ('preparing','planning','checking','unconfirmed','confirmed','applying','running');
```

Run-group members (§9.4) are looked up by group — on every cascade, group status and run page:

```sql
CREATE INDEX ix_runs_run_group_id ON runs (run_group_id) WHERE run_group_id IS NOT NULL;
```

Terminal runs whose logs still wait for the cold tier (§5.2) are found by:

```sql
CREATE INDEX ix_runs_logs_to_archive ON runs (finished_at)
WHERE finished_at IS NOT NULL AND logs_archived_at IS NULL;
```

An environment's run list pages on `(created_at, id)` (`GET /environments/{id}/runs`, §12); its last
finished tracked run (the last applied commit, §9.6) and the non-terminal runs `/metrics` counts at
every scrape (§20.1) have their own partial indexes (migration 0046):

```sql
CREATE INDEX ix_runs_env_created_id ON runs (environment_id, created_at, id);
CREATE INDEX ix_runs_last_finished_tracked ON runs (environment_id, finished_at DESC, id DESC)
WHERE type = 'tracked' AND state = 'finished';
CREATE INDEX ix_runs_non_terminal_state ON runs (state)
WHERE state NOT IN ('finished', 'failed', 'discarded', 'canceled');
```

Their queries render the predicate values as SQL literals: a generic plan of a prepared statement
cannot match a partial index to bind parameters. Every foreign key to `runs` (and
`user_notifications.comment_id` → `run_comments`, and the replies' `run_comments.parent_id`, migration
0048) is indexed, so the cascade of a stack or environment deletion never scans a table per deleted run.

The claim's candidates (§7.2) — read by every poll of every idle worker — by:

```sql
CREATE INDEX ix_runs_claimable ON runs (is_drift, created_at)
WHERE state IN ('queued','confirmed');
```

### 3.6 `run_events`

```
id, run_id FK, from_state, to_state,
actor enum(system|user|worker), actor_id nullable, payload jsonb, created_at
```

### 3.7 `workers` and `worker_pools`

```
worker_pools: id, space_id, name unique, labels jsonb, token_hash, created_at
workers: id, pool_id, name, status(idle|busy|offline), labels jsonb,
         version, runner text nullable (local|docker|isolated, §7.4), tools jsonb nullable (§7.4),
         last_heartbeat_at, registered_at
worker_commands: id, worker_id FK workers ON DELETE CASCADE, type text ("diagnostics"|"cancel_job"),
         status text NOT NULL DEFAULT 'pending' (pending|sent|done|failed), payload jsonb nullable,
         result jsonb nullable, sent_at, attempts int NOT NULL DEFAULT 0, created_at, completed_at
```

`worker_commands` is the downward queue: each row is delivered on the worker's next heartbeat and answered through `POST /worker/v1/commands/{id}/result` (delivery rules in §7.1).

**A pool serves its space.** `worker_pools.space_id` bounds what the pool's workers can claim: only runs of stacks in that space, whatever their labels (§7.2). The same bound applies to an on-demand pool's launches (§7.6) and to the queue's worker compatibility. Labels route within the space only: an environment without labels can be claimed by any worker of its space's pools.

**Pool token and labels (admin).** The pool token is shown once, at creation or rotation; only its hash is stored. `POST /api/v1/worker-pools/{id}/token` rotates it: a new token, returned once (the pool's fields plus `token`, as at creation), the old one refused from then on (one transaction, audited `worker_pool.token_rotated`). Workers already registered keep their own worker tokens; a new registration and the on-demand launcher's calls (§7.6) need the new token. A pool's `labels` (`{key: value}` strings, at most 32, each key and value 1–128 characters without control characters) are editable through `PATCH /api/v1/worker-pools/{id}` (`labels`; `null` or `{}` clears them) — routing, not launch configuration: no `launch_config_changed_at` stamp. The pool's registered workers get their effective labels recomputed in the same transaction (the old pool keys dropped, the new ones laid on top), so a label taken off a prod pool stops matching at once; a key a worker declared itself and the old pool overrode comes back at its next registration only (meanwhile it matches fewer environments, never more). Audited in `worker_pool.updated` (`labels: {before, after}`).

`offline` if heartbeat > 60 s — of silence while the API could hear it: a stretch in which the scheduler itself could not run (an API restart, a DB outage) is not counted, since heartbeats could not land either (§7.5); run whose job is executing on an offline worker (`preparing`, `planning`, `checking`, `applying`, `running`) → `failed (worker_lost)` once claimed more than 120 s ago (`stackd_worker_lost_seconds`; the job's claim time, not the time the worker went silent) — **except a job holding apply credentials** (an `applying` run, or a mutating command run §4.3), reclaimed only after the apply window = apply budget + grace (`apply_reclaim_window_seconds` = `stackd_apply_timeout_seconds` + `stackd_apply_lost_grace_seconds`, default 15 min + 5 min) so a healthy long apply is never failed mid-flight and two workers can't write the same env's state concurrently (§4.2). Its state token and apply OIDC token are minted for that same window (§10.2/§11.2), so by the time it is reclaimed they have expired. **A live worker that no longer runs the job** (a claim response lost to an API restart or a proxy error, terminal reports that never got through): its heartbeat lists the ids of the jobs it is running (§7.1), and each heartbeat that leaves out one of its executing runs — counted only once that run's claim is older than `stackd_worker_lost_seconds`, so a claim response still in flight or a beat sent before the claim never counts — increments `runs.unlisted_heartbeats` (a heartbeat listing it resets it). After **2** such heartbeats in a row the scheduler fails the run `failed (job_not_running)`, with the same claim-age cutoffs as `worker_lost` — a job holding apply credentials waits for the apply window, so two agents sharing a worker name, say, can never write the env's state concurrently. A `cancel_job` answered `running_here: false` by the run's worker (§4.1) ends it the same way at once, under the same cutoffs. An agent that sends no job ids (one predating the listing) is only reaped once offline. `unconfirmed` and `confirmed` runs are **never** reclaimed: their plan job is over and they wait on a human or on the apply claim. The apply needs nothing from the plan worker: any worker takes it past the affinity window (§7.2), clones the run's pinned commit and applies the **saved plan** it downloads from the API (§7.3) — never a re-plan. Workers are disposable, losing the plan worker must not fail them. Targeting by labels (dedicated prod pool recommended): `workers.labels` holds the worker's **effective** labels, computed at each registration — those the worker sends (`STACKD_WORKER_LABELS`, §7.1), then the pool's `labels` on top: the pool's win on a key both set, since they are set by an admin while the worker's are self-declared by its host (a worker of a `tier: dev` pool cannot claim itself into prod runs) — and the claim matches an environment's labels against them (§7.2).

#### On-demand pools (§7.6)

```
worker_pools (cont.): launch_mode text NOT NULL DEFAULT 'manual' (manual|on_demand),
         wakeup_url text nullable, wakeup_api_key_enc bytea nullable (AES-256-GCM, write-only),
         max_launches int NOT NULL DEFAULT 5 (1..100), tools jsonb nullable,
         launch_config_changed_at timestamptz nullable (the last PATCH changing the above)
CHECK launch_mode = 'manual'
      OR (wakeup_url IS NOT NULL AND wakeup_api_key_enc IS NOT NULL AND tools IS NOT NULL)

worker_launches: id (uuidv7), pool_id FK worker_pools ON DELETE CASCADE,
         state text NOT NULL DEFAULT 'pending' CHECK (pending|launched|registered|done|failed),
         run_id FK runs ON DELETE SET NULL (the run that motivated it — informational),
         token_hash text nullable unique (SHA-256 of the single-use `stkl_` token; NULL once consumed),
         token_expires_at, wakeups int NOT NULL DEFAULT 0, last_wakeup_at,
         launched_at, registered_at, finished_at, external_id text nullable (e.g. the ECS task ARN),
         worker_id FK workers ON DELETE SET NULL, error text nullable (the failure reason),
         last_wakeup_error text nullable (the last wake-up's failure), created_at
INDEX (pool_id) WHERE state IN ('pending', 'launched', 'registered')   -- the active launches
INDEX (pool_id, created_at), (run_id), (worker_id)
workers (cont.): launch_id FK worker_launches ON DELETE SET NULL   -- set on a one-shot worker
```

A `manual` pool only has the workers its operators start. An `on_demand` pool is also woken up through its launcher when a run needs a worker (§7.6). `tools` has the shape of `workers.tools` (`{"opentofu": ["1.12.2"]}`, exact versions, keys `opentofu`/`terraform`): what a launched worker will be able to run, declared ahead because the launch is decided before that worker registers. The API refuses an `on_demand` pool without `wakeup_url`, the key, or a non-empty `tools` — at creation and on a `PATCH` whose result would lack one — with the problem a failed body validator answers (RFC 9457, §1): a 422 whose `errors[]` holds one entry per missing field (`{"type": "missing", "loc": ["body", "<field>"], "msg": …}`), so the front shows each under its field. `wakeup_url` is absolute http(s) with no credentials, query or fragment — https on a public host in production (the notification targets' egress rule, §13). The front knows it runs against a production API from `GET /api/v1/health` (`env` = `STACKD_ENV`, `production` there — already exposed, nothing more) and checks the https rule before saving; the public-host rule stays the API's. The key is encrypted with `app/crypto.py` (§13) and never returned: the API exposes `wakeup_api_key_set`; a write without it keeps the stored key, an explicit `null` clears it (the pool must then be `manual`). Switching back to `manual` keeps the rest of the configuration. A PATCH that changes any of the launch configuration (`launch_mode`, `wakeup_url`, the key, `max_launches`, `tools`) stamps `launch_config_changed_at`, which resets the pool's launch backoff (§7.6).

A `worker_launches` row is one on-demand worker started for the pool (§7.6); its state only changes through `app/workers/launches.py`, each move an atomic update guarded on its from-states. `error` is the terminal failure reason only; the last wake-up's outcome is kept apart in `last_wakeup_error` (kept once the launch moves on). `run_id` is the run that motivated the launch — informational: the launched worker may claim any compatible job. A worker registered with a launch token is a **one-shot** worker: its row has `launch_id` set (exposed by `GET /api/v1/workers` and the `/api/v1/health` worker items), and the launch its `worker_id`. Deleting the pool deletes its launches.

### 3.8 Dependencies, outputs and mocks

```sql
env_dependencies (
  id uuid PK,
  upstream_env_id FK, downstream_env_id FK,
  trigger_policy enum('on_output_change','always','never'),
  UNIQUE (upstream_env_id, downstream_env_id),
  CHECK (upstream_env_id <> downstream_env_id)
)

output_references (
  id uuid PK, dependency_id FK,
  output_name text,                 -- upstream Terraform output
  input_name text,                  -- downstream variable (without TF_VAR_)
  mock_value jsonb nullable,        -- §9.3: mock value for bootstrap
  UNIQUE (dependency_id, input_name)
)

env_outputs (
  id uuid PK, environment_id FK, run_id FK,
  name text, value jsonb,           -- NULL if sensitive
  value_hash text, sensitive bool,
  created_at,
  UNIQUE (environment_id, name)
)
```

`env_outputs` holds the environment's current outputs (capture: §9.1). When the worker's final event says it read them successfully (`outputs_complete: true`), the rows of outputs no longer present are deleted — a destroyed environment has none left; without it, the reported outputs are only upserted.

**Across spaces.** A dependency may link environments of two spaces: creating it requires `writer` in both, and the cascade then crosses spaces (§9.2).

Anti-cycle: DFS on creation → 422. Helper `POST /stacks/{id}/dependencies/link-by-name`: bulk edges between environments of the same name across two stacks.

### 3.9 Managed state and hooks

```
state_versions: id, environment_id FK, serial, lineage, size_bytes,
                s3_key, created_by_run_id nullable, deleted_at nullable (soft delete: reads skip such
                rows; no endpoint sets it yet),
                created_at
state_locks:    environment_id PK, lock_id, info jsonb, locked_at,
                run_id FK runs nullable (ON DELETE SET NULL; the run whose state token took the
                lock, NULL for a run-less holder — an import session §11.4; released with that
                run, §11.2)

hooks (platform, §8): id, target_kind enum('stack','environment'), target_id,
       stage enum(before_init|after_init|before_plan|after_plan|before_apply|after_apply),
       name text, command text, on_failure enum('fail','warn'),
       position int, created_at, updated_at

run_logs (hot tier, §5.2): run_id FK, phase text, section text nullable,
       seq int, lines jsonb, created_at — PK (run_id, phase, seq)
```

### 3.10 `cloud_integrations` (OIDC workload, §10)

```
id uuid PK, environment_id FK unique,
provider enum('aws'),                -- gcp/azure in Phase 7
plan_role_arn text nullable,         -- the default roles: both or neither, and neither only next to
apply_role_arn text nullable,        --   at least one entry of `profiles` (CHECK, migration 0056)
region text nullable, session_duration int default 3600,
profiles jsonb default '{}',         -- named AWS profiles (§10.6):
                                     --   {name: {plan_role_arn, apply_role_arn, region|null}}
state_profile text nullable,         -- the state backend identity (§10.6): a key of `profiles`
                                     --   (CHECK state_profile IS NULL OR profiles ? state_profile)
created_at, updated_at
```

`profiles` is a JSONB value of the integration rather than a child table: the set is small and
bounded (≤ 50), always read and replaced whole with the integration (`PUT`, export/import, clone,
claim), never queried, joined or referenced one entry at a time; its validation (§10.6) lives in
the one Pydantic model both the route and the configuration document (§22) use. `state_profile`
names one of them by key (migration 0049), not a separate role pair: the state identity *is* a
named profile, so it reaches every place a profile does.

The profiles every environment of a space shares are declared once, in `spaces.aws_profiles` (§3.0),
with the same shape and the same validation. The identity of a run is the merge of the two (§10.6).

### 3.11 `oidc_signing_keys` (issuer workload, §10)

JWKS rotation with overlap (§10.1) requires persisting keys with their `kid`: the old one stays published as long as in-flight tokens use it.

```sql
oidc_signing_keys (
  id uuid PK,
  kid text unique,                   -- exposed in the JWKS and the JWT header
  algorithm text default 'RS256',
  public_jwk jsonb,                  -- published on /oidc/jwks
  private_key_encrypted bytea null,  -- local key: AES-256-GCM (§1)
  kms_key_arn text null,             -- KMS key: only its ARN; the private key never leaves KMS
  status enum('active','retiring','retired'),  -- only 1 'active' at a time (partial unique index)
  created_at, retiring_at nullable, retired_at nullable
  -- CHECK num_nonnulls(private_key_encrypted, kms_key_arn) = 1
)
```

**Signer.** `STACKD_OIDC_SIGNER=local` (default) keeps an RSA-2048 key AES-GCM encrypted in the row and signs in process; `STACKD_OIDC_SIGNER=kms` + `STACKD_OIDC_KMS_KEY_ARN` signs every workload token through `kms:Sign` (`RSASSA_PKCS1_V1_5_SHA_256` = RS256; the API builds the JWS itself), the private key never entering the API — required in production unless `STACKD_ALLOW_LOCAL_SIGNER=true` acknowledges a local key (the API refuses to start otherwise; see risk §13 / PLAN §5). A KMS key is registered from `kms:GetPublicKey`: it must be `SIGN_VERIFY`, RSA ≥ 2048, support RS256 (else 422); its `kid` is derived from its public key like a local key's. The API needs `kms:Sign` + `kms:GetPublicKey` on it, nothing else.

**Rotation.** A new `active` key, the old one moves to `retiring` (`retiring_at` set; still in the JWKS, no longer signs), then `retired` (out of the JWKS) once the longest token it can have signed has expired: max(plan cap 30 min, apply budget + grace) + 5 min clock skew — a scheduler task (§7.5, advisory-locked) does it. Triggers: `POST /api/v1/oidc/keys/rotate` (admin; `{"kms_key_arn"}` for a KMS key, empty for a new local key — refused 422 on a KMS issuer), and, automatically, an issuer configured for KMS whose active key is still local (or absent) rotates to the configured key on its next signature — switching the setting is the whole migration. `GET /api/v1/oidc/keys` (admin) lists them (public metadata only). Rotating to a key the issuer
already knows (switching back to a KMS key used before — `retiring` or `retired`) reactivates it —
same kid — rather than refusing, signing from then on through the ARN just configured or requested
(the same key material can sit behind another ARN, e.g. a multi-region replica); only a key that
already signs is refused (409). Every rotation is serialized by a transaction-level advisory lock.
The key is provisioned on first use in a database session of its own: key management never commits
or rolls back the caller's transaction (a job claim). Provisioning is idempotent under concurrency:
under the lock it re-checks the active key, and a concurrent provisioning that won anyway (unique
violation, or "already active" from a replica that does not take the lock) is used as is — concurrent
claims and `GET /oidc/jwks` never fail on it.

**Signing failures at claim.** A token that cannot be signed is classified:

- **transient** — KMS throttling, KMS or the network unreachable or timing out, a KMS 5xx, the
  API's own credentials mid-refresh, no database connection for the provisioning session (pool
  exhausted — it needs a second connection while the claim holds one — or a connection lost): the
  claim is rolled back, the run keeps its state (`queued`, or `confirmed` — an approved apply keeps
  its approval) and is not offered again before its claim backoff (§7.2), and the worker gets
  **503** `code=<marker>`, `retryable: true`; it polls again;
- **permanent** — access denied, key disabled / pending deletion / not found, an unusable key (not
  RSA ≥ 2048 `SIGN_VERIFY` RS256), an invalid ARN, no AWS credentials, anything unrecognized: the
  job's run fails closed at claim, `run.apply_failed` with `reason: oidc`, the worker getting nothing
  (204).

`run.error` and the audit `detail` carry a generic marker only — `oidc_signing:<code>`, e.g.
`kms_access_denied`, `kms_key_disabled`, `kms_key_not_found`, `kms_key_unusable`, `kms_invalid_arn`,
`kms_no_credentials`, `kms_rejected`, `signing_failed` (transient: `kms_throttled`, `kms_unavailable`,
`kms_unreachable`, `db_unavailable`) — never the provider's message (role/key ARNs, account id),
which is logged server-side (`oidc.signing_failed`, admin log view). The payload build runs in a
savepoint: a failed claim discards what it staged on the run (`used_mocks`, inputs, provenance,
`used_secret_fallback`) and its audit events (`dependency.mock_consumed`, `secret.fallback_used`) —
they only stand for a job handed out. Audited: `oidc_key.rotated` (actor the admin, or `system`;
context kid, backend, ARN, previous kid, `reactivated`, and for a reactivation `previous_status` and
`replaced_kms_key_arn` when the ARN changed), `oidc_key.retired` (`system`).

---

## 4. Run state machine

### 4.1 Diagram

```
                  ┌──────────┐
   trigger ──────▶│  queued  │── env locked / active run: waits
                  └────┬─────┘
                  ┌────▼─────┐
                  │preparing │ claim, clone, setup tool, hooks before/after_init, init
                  └────┬─────┘
                  ┌────▼─────┐
                  │ planning │ commit pinned, hooks before_plan, plan -out + show -json,
                  └────┬─────┘ saved plan uploaded (tracked/destroy with changes, §7.3)
                  ┌────▼─────┐
                  │ checking │ hooks after_plan (tfsec, infracost, scripts)
                  └────┬─────┘   fail → failed; warn → forced confirmation
         ┌────────────┼────────────────────┐
  empty  │            │ changes             │ type=proposed
  plan   │            ▼                     ▼
         │     ┌─────────────┐       ┌──────────┐
         │     │ unconfirmed │       │ finished │ (plan-only)
         │     └────┬───┬────┘       └──────────┘
         │  confirm │   │ discard ──▶ discarded
         │ (can_app-│
         │  ly: tier│
         │  + role) │
         │     ┌────▼─────┐
         │     │confirmed │ (the plan's worker is preferred for 60 s, then any worker)
         │     └────┬─────┘
         │     ┌────▼─────┐
         │     │ applying │ clone pinned commit, download saved plan, init, hooks before_apply,
         │     └────┬─────┘ apply plan.tfplan, output -json, hooks after_apply
         ▼          ▼
      ┌──────────────────┐
      │     finished     │──▶ scheduler hooks: capture outputs, cascade, audit
      └──────────────────┘
```

Terminal: `finished`, `failed`, `discarded`, `canceled`. `canceled`: user on `queued`/`confirmed`/`unconfirmed` (not claimed yet, or waiting on a human), the system when a PR closes or gets a new commit (its proposed runs not claimed yet; one a worker executes gets the stop request below, §18.3), or a rollout's cancel on its member runs that are `queued`, `unconfirmed` or `confirmed` and not claimed yet (§21.4 step 8 — `confirmed → canceled` is that edge). **Cancelling a run a worker is executing** is a request, not a transition: `POST /runs/{id}/cancel` records `runs.cancel_requested_at`, audits `run.cancel_requested` and queues a `cancel_job` command for the worker's next heartbeat (§7.1) — one transaction. The worker interrupts its tool (SIGINT, a graceful stop: tofu finishes the operation in flight, releases the state lock, exits; SIGKILL only after `STACKD_CANCEL_GRACE_SECONDS`, default 120) and reports `job_canceled`; only then does `transition()` end the run. A job that holds **no apply credentials** (preparing, planning, checking, a read-only command) ends `canceled`; one that does (`applying`, a mutating command, §4.3) ends **`failed` with `error=canceled_during_apply`** — `applying` is never `canceled`, since the infrastructure may be partly changed — and nothing cascades. Stopping a job that holds apply credentials needs `can_apply` (the gate of starting it); any other needs `writer`. Idempotent: asking again re-queues the command (the first may have been lost) without a second audit. If the plan finishes before the stop reaches it, the run ends `canceled` instead of going to `unconfirmed`/`confirmed` — a stopped plan is never auto-confirmed. Once an apply has succeeded the worker ignores a later stop (what is left — recording the outputs — must finish). A worker that is offline never reports: `worker_lost` (§3.7) ends the run. A worker that answers `running_here: false` for a run still assigned to it does not run its job (a lost claim response): the run is failed `job_not_running` (§3.7) — at once if its claim is older than `stackd_worker_lost_seconds` (the apply window for a job holding apply credentials); a later stop request or the heartbeat listing ends it otherwise. Any terminal state drops the run's saved plan (§11.3).

Command runs (§4.3) take a shorter path: `queued → preparing → running → finished | failed` (or, on a stop request, `canceled` — a read-only command — or `failed` — a mutating one, as above).

### 4.2 Transition rules

| Transition | Actor | Conditions |
|---|---|---|
| `queued → preparing` | worker (claim) | no active run on the env, env not locked, a worker of a pool in the stack's space (§3.7), compatible labels |
| `planning → checking` | worker | plan OK **and ≥ 1 after_plan hook**. Without an after_plan hook, `checking` is skipped: the transitions `planning → unconfirmed / confirmed / finished` exist, with exactly the same conditions as their equivalents from `checking` |
| `checking → unconfirmed` | worker | checks OK or warn; non-empty diff. A warn **forces** confirmation even if autodeploy |
| `checking → confirmed` | system | all checks OK, non-empty diff, `autodeploy=true`, env not protected, a `tracked` run (a `destroy` never autodeploys: only an approver passing `can_apply` + `can_destroy` confirms it), `used_mocks=false`, `used_secret_fallback=false` (§15.5 — such a plan stops at `unconfirmed`, never fails at the apply claim; `allow_fallback_apply` lets an approver confirm it, never autodeploy), no `plan_options` (a targeted / replace plan is always confirmed by a human, §3.5), the run belongs to no rollout — **or** the run belongs to a started rollout whose gate is open and passes its gate (§21.5) |
| `planning/checking → finished` | worker | empty diff, or a `proposed` run whatever its diff (plan-only). No outputs are captured here: only an apply records them (§9.1) — `applying → finished`, or `applying → failed` on an `after_apply` hook (§8.3) |
| `unconfirmed → discarded` | user (`writer`) | `POST /runs/{id}/discard` — the plan is dropped, never applied. Only from `unconfirmed` (409 otherwise): a run in any other state is canceled or stopped instead |
| `queued / confirmed / unconfirmed → canceled` | user, or system | a user's cancel (a `confirmed` run is not claimed yet); the system when a PR closes or gets a new commit (its proposed runs not claimed yet, §18.3) or a rollout is canceled (its member runs not claimed yet, §21.4 step 8) |
| `preparing / planning / checking / running → canceled` | worker | `job_canceled` after a stop request (§4.1) — a user's, or the system's for a proposed run of a closed or updated PR (§18.3) — the job holding no apply credentials |
| `applying → failed` (`canceled_during_apply`) | worker | `job_canceled` after a stop request on a job holding apply credentials; a run already `applying` is never `canceled` |
| `unconfirmed → confirmed` | user (or system: a rollout re-approval, §21.6) | `can_apply(user, env)` = role∈{approver,admin} AND `env.tier ∈ allowed_tiers` (§2.4); ≠ triggerer if the tier requires four-eyes, the env is `protected` or sets `require_second_pair_of_eyes`; for a `destroy` run: `can_destroy` required; **blocked if `used_mocks` and `allow_mock_apply=false`** (likewise `used_secret_fallback` and `allow_fallback_apply=false`, §15.5) |
| `confirmed → applying` | worker (claim) | the plan's worker within the affinity window — unless it is offline —, then any compatible worker (§7.2); re-checks `allow_mock_apply` and the secret-fallback gate against the apply-time resolution (§9.3/§15.5). The apply job clones the pinned commit and applies the run's **saved plan** (§7.3); a missing or unreadable plan fails the run — it never re-plans |
| `applying → finished` | worker | apply exit 0 + outputs uploaded + no failing `after_apply` check (one that fails → `failed`, the outputs still recorded, nothing cascades, §8.3) |
| `* → failed` | worker/system | a tofu command failing (a plan fails on any exit but 0 or 2, an apply or a command on any non-zero exit), the plan JSON unavailable (§8.3), a hook `fail` at any stage (§8.3), timeouts — the worker hard-kills the process group past its budget: the apply (and a mutating command run, §4.3) past `stackd_apply_timeout_seconds` (default 15 min, sent as `apply_timeout_seconds`), a hook past the hook timeout (10 min, `STACKD_HOOK_TIMEOUT_SECONDS`, then it fails by its `on_failure`), any other subprocess past the agent's 2 h cap (separate prepare/plan budgets are not enforced yet); `worker_lost` and `job_not_running` (§3.7); `commit_mismatch` (§7.3); an unresolvable dependency, secret or workload token at claim, a GitHub App repository that cannot be read (`github_app:<code>`, §18.2), or any other non-transient error building the job (`job_build_failed:<type>`, §7.2) — plan or apply claim, the claim having moved the run to `preparing`/`applying` first (§9.3, §15.2, §3.11). A worker-executed state only: `unconfirmed` and `confirmed` have no `→ failed` edge, and a `job_failed` report on a run its worker no longer executes is refused (409, §7.3) |

Single function `transition(run, to_state, actor, payload)` (`app/runs/transition.py`): legality (its `ALLOWED` edge table), atomic update guarded on `from_state` — the row re-read `FOR UPDATE` where `state = from_state` (409 `Concurrent modification` if it moved), a rollout member's rollout locked first (§21.3) — `run_event`, audit event when the caller passes one (human or terminal actions), the notification / VCS / in-app outboxes and the rollout's progress (§17, §18, §21), WS publication (`NOTIFY`, §5.3). A terminal state also stamps `finished_at`, drops the saved plan (§11.3) and releases the state lock the run holds, if any (audited `state.lock_released`, §11.2). Everything in the caller's transaction: `transition()` never commits. The cascade (§9.2) is run by the caller, after the transition to `finished`.

### 4.3 Command runs

A `RunType.command` run executes **one allowlisted tofu/terraform subcommand** (`import`, `state list/show/rm/mv`, `taint`, `untaint`, `output`, `show`, `validate`, `providers`, `refresh`, `force-unlock`) instead of the plan→apply flow — for state surgery and adoption that `plan`/`apply` can't express. It is **not** arbitrary shell: the worker runs `<tool> <command> <args>` with the command taken verbatim from the allowlist.

**Option allowlist** (`app/runs/commands.py`), closed by default: an arg starting with `-` is refused (400 problem+json) unless the command's allowlist names it:

| Command | Allowed options |
|---|---|
| `refresh` | `-target=<addr>` — repeatable, same address validation as a targeted plan (§3.5), at most 50, deduplicated |
| `state rm`, `state mv` | `-dry-run` |
| any other | none |

Never anything that could print values (`-json`, `-raw`), point the tool elsewhere (`-state`, `-chdir`, `-backend*`), skip the lock (`-lock=false`) or inject variables (`-var*`). The API stores the args **options first** (Go's flag parsing stops at the first positional), so the agent passes them verbatim. The environment's repo var files (§3.4) are the agent's to add, not the user's: `import` and `refresh` — the commands that read variables — get their `-var-file=` flags (then Stackd's own files) before the stored args; no other command does.

**`force-unlock`** releases a stuck lock on a backend Stackd does **not** manage (`managed_state=false`, e.g. S3 + DynamoDB): exactly one arg, the lock ID (`[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`, 400 otherwise). It is **admin-only** (the instance `admin` role — parity with `DELETE …/state/lock`) on top of the mutating-command gate (`can_apply`), and holds apply credentials. On a `managed_state=true` environment it is refused with 409 problem+json pointing to `DELETE /api/v1/environments/{id}/state/lock`: the platform owns that lock (§11.2). The agent runs `<tool> force-unlock -force <LOCK_ID>` — it adds `-force` itself (non-interactive); the user never passes a flag. Lifecycle: `queued → preparing → running → finished | failed`. The subcommand + args live in `runs.command` (`{name, args}`). Endpoint: `POST /api/v1/environments/{env_id}/commands`. Permissions: read-only commands need `writer`; **mutating** commands (import, state rm/mv, taint, untaint, refresh, force-unlock) require `can_apply(user, env)` — the same gate as an apply; `force-unlock` also the admin role. The worker receives the **apply** OIDC role for mutating commands and the (read-only) **plan** role otherwise. A mutating command, like an applying run, **holds apply credentials**: its state token TTL and OIDC cap are the apply window (`apply_reclaim_window_seconds`, §3.7), the worker hard-kills its subcommand past the apply budget (`apply_timeout_seconds` of the claim payload), and worker-lost detection only reclaims it after the apply window (§7.5). The trigger is audited (`run.command_triggered`, context `command` and the stored `args`) and so is completion (`run.command_executed`). The Stackd-managed lock is released by its own endpoint (`DELETE …/state/lock`, §11.2), never by a command run.

---

## 5. Job logging system

### 5.1 Ingestion (worker → API)

```
POST /worker/v1/jobs/{id}/logs
  { "phase": "planning", "section": "hook:infracost" | null,
    "seq": 42, "lines": [ {"t": "...", "msg": "..."} ] }
```

- `seq` strictly increasing per phase → idempotency of retries.
- `phase` is a log phase (the run state the lines belong to, §4): `[A-Za-z0-9_.-]{1,64}`, else 422 — it names the chunk's archive object (§5.2).
- `section` distinguishes hooks from the terraform stream (dedicated sections in the viewer).
- Agent buffer: 1 s / 32 KB — a command's output is sent once its oldest unsent line has waited 1 s or 32 KB are waiting, and the rest when the command exits (a timer thread sends a quiet command's last lines, the reader never polls). Shipping is **decoupled from the command**: the reader only masks and queues the lines; one sender thread per job ships the chunks in queue order (so each phase's seq in order) and sends a chunk the API did not take again — after its own retries (§7.3) — for as long as the job runs. A log failure never ends, kills or stalls the command (tofu is never blocked on its stdout). The queue is bounded (8 MiB): past it new lines are dropped and a `[stackd] N log line(s) dropped: …` line takes their place; a chunk refused with a 4xx is dropped. A command's end waits up to 30 s for its output to reach the API (so a job's report follows its logs), the job's end as long for the rest; what is still unsent then is given up (agent log `agent.log_lost`), the job is not held for it. The local runner decodes output as UTF-8 with replacement (a stray byte shows as U+FFFD, never fails the job). **Masking before sending of ALL the run's sensitive values** — `sensitive_env` *and* the `tfvars` marked `sensitive` (§3.3) — replaced with `***` (one pass over the line whatever the number of values; where two values overlap in the text, the whole overlapping run is one `***`). The agent builds the masking table from the claim payload, not only from `sensitive_env`.
- **`plan.json` and hooks**: `tofu show -json` lists the run's variable values in clear, sensitive ones included. **Repo** hooks only ever read a **masked copy** (§8.3): every value tofu marks sensitive and every value of the masking table above replaced by `***`; the uploaded `plan.json` artifact is that copy too. **Platform** hooks (trusted, §8.1) read the raw JSON: one that dumps it can re-print a sensitive value to its stdout, where the value-based masking above still applies. Residual limit: a short or transformed secret (base64, substring) escapes value-based masking — in hook stdout, and in the repo hooks' copy wherever tofu did not mark the value sensitive itself — a **documented** limit, do not put exploitable secrets in non-sensitive `tfvars`. The check tools (tfsec/checkov/infracost) do not print values by default.
- **Cleartext tripwire (Phase C)**: after a phase, the agent scans the plan (`show -json`) and apply (`output -json`) for any value Stackd treats as sensitive appearing verbatim in a **non-sensitive** output — terraform only redacts outputs the *repo* marked `sensitive = true`, so a sensitive Stackd variable echoed by an unmarked output leaks. On plan it flags the run with a `secret_leak_suspected` **warn** check (config `STACKD_LEAK_TRIPWIRE=fail` aborts the run before any apply); on apply it is warn-only (a masked log line) since the infra has already changed. The tripwire **narrows, does not eliminate**, the leak surface — a transformed secret still escapes value-based detection. The human-readable `show` already relies on terraform's own `(sensitive value)` redaction; only the masked JSON artifact is uploaded.
- ANSI sequences preserved (color rendering on the front side).

### 5.2 Two-tier storage

| Tier | Where | When | Usage |
|---|---|---|---|
| Hot | table `run_logs` | during the run + 7 d | live + recent |
| Cold | S3 `logs/{run_id}/{phase}.log.gz` | async archiving at end of run | history (1 year then lifecycle) |

`GET /runs/{id}/logs?phase=&after_seq=&limit=` serves one or the other transparently. `GET /runs/{id}/logs/download?phase=all`.

> **Status**: done. A periodic task (§7.5) archives each run's logs once it has been terminal for
> 60 s (the agent's last buffered chunks, §5.1; 20 runs per tick) — one gzip'd JSONL
> object per phase, one `{seq, section, lines}` chunk per line — and stamps `runs.logs_archived_at`;
> the hot rows are purged `log_hot_retention_days` (7, env `LOG_HOT_RETENTION_DAYS`) after that, by
> the daily retention task, 50 runs per transaction. `GET …/logs` serves the hot rows while the run has any, and falls back
> to the archive once they are gone (same chunks, same order, `phase`/`after_seq`/`limit` honoured —
> the archive downloads and decompresses only the phases the answer needs; `limit` caps the chunks,
> ordered by (phase, seq): a client pages one phase with `phase` + `after_seq` = its last seq; a
> `phase` outside `[A-Za-z0-9_.-]{1,64}` — it ends up in an S3 key — is refused with 422 at ingest
> (§5.1), reads nothing from the archive, and is refused with 400 by the download).
> `GET …/logs/download?phase=all|<phase>` returns plain text (ANSI kept, phases in the order a run
> goes through its states — planning, checking, applying, or running; any other after them, by name
> — never by the lines' `t`, a time of day that would misorder a run crossing midnight; each phase's
> chunks by `seq`; hooks prefixed `[hook:x]`), from either tier, streamed one phase at a time. If S3 is down the run stays unarchived and its
> hot rows untouched — retried next tick; a read that falls back to an archive S3 cannot serve answers 503, never an empty log. The 1-year S3 expiry is a bucket lifecycle rule (ops), not
> application code. A chunk ingested after its run was archived is not re-archived.

### 5.3 Live distribution

Single multiplexed WebSocket `/api/v1/ws` (the access token goes in the first message, `{"type": "auth", "token": …}`, not in the URL): `{"sub": "run:<id>"}` → light signals `{"kind": "log", run_id, phase, max_seq}` and `{"kind": "run_event", run_id, to_state}` — never the content — each tagged with the subscription it came on (`{"sub": "run:<id>", "kind": …}`), so the client routes it to that channel's listeners. The other channels: `environment:<id>` (its runs' `run_event`), `user:<id>` (the caller's own `notification` feed, §17), `rollout:<id>` (`rollout_event`, §21.7), `bulk_plan:<id>` (its runs' `run_event`, §24) and `pool:<id>` (`{"kind": "launch_event", launch_id, pool_id, state}` on every change of one of the pool's on-demand launches — created, moved, a wake-up's outcome recorded, §7.6 — granted to an instance admin only, as the pool routes); `{"unsub": "run:<id>"}` releases a subscription (unknown → no-op; signals still queued for it are dropped). On a `log` signal the front fetches the new chunks with REST `GET …/logs?phase=&after_seq=`; on a `run_event` it invalidates its queries. Reconnection → the front invalidates its queries and the same REST GET `after_seq` fills each phase's gap, then the stream (DESIGN §6).

**Auth in the first message, never in the URL.** The server accepts the connection, then the client's first message must be `{"type": "auth", "token": "<access token>"}` (a fresh one on every reconnect); anything else, an invalid or expired token, or a disabled user closes the socket with code **4401**. The front answers a 4401 with a token refresh (§2.5), then reconnects; a refused refresh ends the session. A `?token=` query parameter is ignored: a URL leaks to proxy/LB logs, browser history and `Referer`. Subscriptions are checked per channel against the caller's spaces.

**Multi-replica fan-out (without a broker).** A WS client is connected to **one** API replica; the event (transition or log chunk) may be produced on **another** replica. The bridge is **Postgres `LISTEN/NOTIFY`**:

- `transition()` (§4.2) and log ingestion (§5.1) emit a `NOTIFY` on a per-entity channel (`run_<id>`, `env_<id>`) **in the same transaction** as the write — as do the launch moves (`pool_<id>`, `app/workers/launches.py`).
- The `NOTIFY` payload carries only a **lightweight signal** — `{kind, run_id, phase, max_seq}` for a log chunk, `{kind, run_id, to_state}` for a transition — never the content (8 KB `NOTIFY` cap, and log lines can be large).
- On receipt, each replica forwards the signal, tagged with the client's `sub`, to its locally subscribed WS clients, which re-read the source over REST (`run_logs` after `after_seq`, or the run). The front sees the same sequence as on REST reconnection — a single read path, idempotent by `seq`.

**Resilience and bounds** (`app/ws/`):

- Each replica holds **one** `LISTEN` connection, supervised: a termination listener catches a clean loss, a `SELECT 1` every 30 s (10 s deadline, the same deadline bounding every `LISTEN`/`UNLISTEN`) catches a half-open one. A lost connection is reopened with a capped exponential backoff (0.5 s → 30 s) and re-`LISTEN`s on every channel that still has a subscriber. Signals sent while it was down are gone, so when the loss is detected the replica **closes its clients' sockets with code 1012** (service restart): they reconnect within a second or so (jittered, no backoff) and re-read what they show (DESIGN §6). Reconnecting while the hub is still down fails the socket the same way; the client backs off.
- Queues are bounded (256 signals per socket): when a client stops reading, the **oldest** pending signal is dropped — they are re-read hints, the newest one carries the most.
- A socket's subscriptions are deduplicated (a repeated `sub` is a no-op) and capped at `STACKD_WS_MAX_SUBSCRIPTIONS` distinct channels (default 1000); one more closes the socket with **1008**; an `unsub` frees its slot. The front unsubscribes a channel when its last listener goes; after a 1008 it reconnects at once and re-subscribes only to what it still wants (a second 1008 in a row backs off).
- The auth message must arrive within `STACKD_WS_AUTH_TIMEOUT_SECONDS` (default 10) of the accept, else **4401**.

In the single-replica MVP, `LISTEN/NOTIFY` remains the mechanism (no "in-process" branch to maintain); it scales as-is up to several replicas before requiring a real bus (abstract `EventBus` interface, like `JobQueue`).

### 5.4 Viewer (front)

Specified in **DESIGN.md §5.3**: virtualization, collapsible sections per phase and per hook, follow-tail, search, `#L1234` anchors, ANSI rendering, timestamps toggle, download.

---

## 6. Audit — "who applied what"

### 6.1 Table `audit_events` (append-only)

```
id uuid PK (v7), actor_kind enum(user|worker|system|webhook), actor_id nullable,
                                    -- 'webhook' reserved, never written: what an incoming
                                    --   webhook causes is recorded as 'system'
actor_email text nullable,          -- denormalized: readable even if user deleted
action text,                        -- taxonomy §6.2
target_kind text, target_id uuid,
context jsonb,                      -- per action (§6.2): environment_id, commit, reason, fields...
ip, user_agent nullable, created_at
```

**Real immutability, not just "no API"**: the absence of an update/delete endpoint does not protect against a bug or an application compromise. The application DB role only has `INSERT` and `SELECT` on `audit_events` (`REVOKE UPDATE, DELETE` — a deployment step for the operator: no migration issues it, since the migrations usually run as the tables' owner), a `BEFORE UPDATE OR DELETE` trigger raises an exception (created by migration 0001: the enforcement that holds even without the REVOKE), and retention purging goes through a distinct role, separate from the application role and itself audited. 2-year retention (`audit_retention_days` = 730, env `AUDIT_RETENTION_DAYS`): a daily task (§7.5) purges older events on a connection of the `stackd_audit_purge` role (created `NOLOGIN` by migration 0031 — an operator gives it a login and sets `STACKD_AUDIT_PURGE_DATABASE_URL`; without that URL no purge runs). The role holds `SELECT, INSERT, DELETE` only, and the append-only trigger lets exactly that role delete; it deletes in batches of 5,000 rows, one transaction each (a large backlog never becomes one long, lock-heavy delete), and every batch that deleted anything writes an `audit.purged` event (actor `system`, target_kind `audit`, context `deleted` — that batch's count —, `before`, `retention_days`) in the same transaction as its delete. Indexes: `(created_at)`, `(actor_id, created_at)`, `(target_kind, target_id, created_at)`, `(action, created_at)`.

### 6.2 Taxonomy

The exhaustive list of actions the API emits (to check it: `grep -rn 'action="' api/app`, plus the
`audit_action=` of each `transition()` call and the per-field map in `users/router.py`):

```
auth.login / auth.logout / auth.domain_denied / auth.refresh_reuse_detected
                                  # login / logout: actor = the user signing in or out
space.created / space.member_set / space.member_removed            # Phase F memberships (§2.4);
                                  #   member_set context: user_id, role, allowed_tiers, can_destroy
space.aws_profiles_updated        # §10.6; context added / removed / changed (profile names);
                                  #   not written when nothing changes
stack.created / stack.updated / stack.deleted
                                  # updated: context fields = the field names sent (an import, §22:
                                  #   those it changed), repo_secret and webhook_secret included —
                                  #   the name only, NEVER the value
                                  # stack/environment.created context: via=github_import when
                                  #   created by an import (§18.7)
github_app.connected / github_app.installed / github_app.uninstalled /
github_app.updated / github_app.disconnected     # §18.2 — context: owner, app_id or installation_id,
                                  #   space_id; installed/uninstalled: system actor when GitHub's
                                  #   event reported it. Never a key, a secret or a token
environment.created / environment.updated / environment.deleted   # created: also by a clone
                                  #   (context cloned_from, autodeploy, autodeploy_off_reason, §21.2)
                                  # updated: written only when a field actually changed (a no-op
                                  #   PATCH writes nothing); context fields = the changed field names,
                                  #   changes = {field: {before, after}} for those fields only
                                  #   (backend_config as "set"/null, never its content), name, tier
audit.purged                      # retention purge of old audit events (§6.1) — actor system
environment.head_refreshed        # manual head refresh (§9.6) — context: branch, old_sha, new_sha
environment.inputs_discovered     # discover-inputs created placeholder env variables (§20.3)
environment.drift_detected / environment.drift_cleared               # §19.4
environment.out_of_band_change_detected   # §19.7 — actor system; context run_id, expected_serial,
                                          #   observed_serial, lineage_changed
environment.out_of_band_change_cleared    # §19.7 — reason applied (actor system, run_id) |
                                          #   acknowledged (the user; expected/observed serials)
variable.created / variable.updated / variable.deleted   # stack, env and set variables — context:
                                                          #   name, sensitive — NEVER the value
variable_set.created / variable_set.updated / variable_set.deleted
variable_set.attached / variable_set.detached   # detached: manual, or with its target — context
                                                #   reason = stack_deleted | environment_deleted
                                                #   | tier_deleted (§3.2, §3.4)
hook.created / hook.updated / hook.deleted      # deleted: manual, or with its stack/env (reason, §3.2)
notification_target.created / notification_target.updated / notification_target.deleted
                                                # deleted: manual, or with its stack/env (reason, §3.2)
run.triggered / run.destroy_triggered / run.command_triggered / run.promoted   # §4.3, §9.7
                                  # triggered / destroy_triggered: context environment_id, type,
                                  #   tier, + plan_options for a targeted / replace plan (§3.5)
                                  # run.triggered by the system: context via = cascade (§9.2) |
                                  #   rollout (§21.4: rollout_id, environment_id, commit)
run.confirmed ⭐                  # a human confirm, or the system: on autodeploy (context
                                  #   autodeploy), or under a rollout's approval (context via =
                                  #   rollout, rollout_id, approved_by, approved_by_email, §21.5)
run.cancel_requested              # a user asked the worker to stop an executing run (§4.1) — once per run;
                                  #   or the system, for a PR's proposed run (reason pr_closed / pr_updated, §18.3)
run.discarded / run.canceled      # canceled: also the worker, on `job_canceled` (context reason cancel_requested); a user, or the system when a PR closes or gets a new commit (reason pr_closed / pr_updated, §18.3);
                                  #   a rollout's cancel: the canceller, context via = rollout (§21.8)
run.plan_finished                 # plan-only terminal: empty diff, or a proposed/drift run
run.applied ⭐ / run.command_executed
run.apply_failed                  # any failed run, whatever its phase, unless a check failed it —
                                  #   context phase, or reason: cancel_requested (a stopped apply, §4.1) |
                                  #   worker_lost | job_not_running | commit_mismatch | dependency |
                                  #   secret | oidc | repository (a GitHub App repo unreadable at claim, §18.2) |
                                  #   internal (an unexpected error building the job at claim)
                                  #   (§7.2/§7.3, §3.11)
run.errored_state_saved           # an apply / mutating command could not persist the state and
                                  #   its worker uploaded tofu's errored.tfstate (§7.3) — actor
                                  #   worker; context environment_id, key, size_bytes — never the state
run.check_failed                  # a hook check with on_failure=fail failed the run, at any stage
                                  #   (§8.3) — context phase = the failing stage
run.check_warned                  # a job (plan or apply) ended — finished, failed or stopped — with warn
                                  #   checks; context: checks (their names), stages (where they ran)
state.force_unlocked / state.import_session_created   # §11.2, §11.4
state.lock_released               # system: the run holding the managed-state lock ended, so transition()
                                  #   released it (§11.2) — context reason = run_ended, run_id, run_state, lock_id
dependency.created / dependency.deleted / dependency.mock_consumed   # created: also via link-by-name,
                                  #   or a clone (via = clone, upstream_kind, §21.2)
dependency.updated                # policy / output references changed by a config import (§22.3)
variable_set.attachment_updated   # an attachment's priority changed by a config import (§22.3)
service_account.created / api_token.created / api_token.revoked   # §23 — never the token
space.config_exported / space.config_imported   # §22 — every item an import writes is also
                                  #   audited under its own action, context via = import
cloud_integration.created / cloud_integration.updated / cloud_integration.deleted
                                  # created/updated: context profiles (their names, §10.6)
oidc_key.rotated / oidc_key.retired            # issuer signing key (§3.11)
worker_pool.created / worker_pool.deleted
worker_pool.updated                            # launch config (§7.6): context fields + new values;
                                               #   the key only as "changed"/"cleared", never its value;
                                               #   labels (§3.7): labels {before, after}
worker_pool.token_rotated                      # pool token rotated (§3.7) — context name; never the token
worker.rejected                                # a non-docker runner refused in production (§7.4)
worker.launch_failed                           # an on-demand launch failed (§7.6) — target the pool;
                                               #   context launch_id, error, external_id. Actor worker
                                               #   when the launcher reports it (pool token), system
                                               #   when the scheduler times it out
worker.diagnostics_requested                   # read-only debug bundle (cf. §observability)
user.role_changed / user.apply_tier_changed / user.destroy_permission_changed / user.disabled
tier.created / tier.updated / tier.deleted     # configurable tier catalog (§2.4)
secret_source.created / secret_source.updated / secret_source.token_rotated / secret_source.deleted
secret.fallback_used / secret.fallback_overridden                    # §15
environment.cloned                                                   # §21.2
rollout.created / rollout.approved / rollout.paused / rollout.resumed    # §21.8
rollout.retried / rollout.canceled / rollout.succeeded / rollout.failed  # §21.8
bulk_plan.created / bulk_plan.canceled                               # §24 (+ one event per run)
comment.created / comment.updated / comment.resolved / comment.reopened / comment.deleted
                                  # plan-review comments (§16.3) — target the comment; context
                                  #   run_id (+ parent_id, anchor_kind) — NEVER the body
```

Not audited by a dedicated action: a run failed because an external secret could not resolve is
`run.apply_failed` with `reason: secret` (§15.6).

`run.confirmed` + `run.applied` = the answer to "who applied what". Both target the run and carry its transition (`from`, `to`). `run.confirmed`: the confirmer as actor, `environment_id` and `commit` in context — or the system as actor, with `autodeploy: true` or the rollout's approval (above). `run.applied`: the worker as actor, `environment_id` and `commit`. The plan summary and the logs are read from the run, not from the event: no longer reachable once the run is deleted with its environment. The assumed IAM role is not recorded in either event.

### 6.3 Assumed double write

`run_events` = the fine-grained mechanics of the state machine. `audit_events` = the denormalized business journal. The audit event is written **in the same DB transaction** as the action — no bus, no loss.

### 6.4 API and UI

```
GET /api/v1/audit?actor=&action=&target_kind=&target_id=&from_=&to=&limit=   (admin; limit ≤ 1000, default 200)
GET /api/v1/audit/export?actor=&action=&target_kind=&target_id=&from_=&to=   (admin, CSV)
```

The export streams: rows are read through a server-side cursor (batches of 500) and written as they
come, newest first, whatever the size of the filtered set.

Each listed event carries its stored columns — except `actor_id`, `ip` and `user_agent`, which the
list does not return — and two display labels computed at read time (never stored, so a renamed stack
shows its current name; a deleted target falls back to the name in `context`, else null):

- `actor_label` — the user's email, `worker <name>` for a worker, `system`, `webhook`.
- `target_label` — `<stack>/<env>` for an environment, `run <last 8 hex of the id> · <stack>/<env>`
  for a run, `comment on run <short> · <stack>/<env>`, `dependency <upstream> → <downstream>`, and
  `<kind> <name>` for the named kinds (`stack X`, `space X`, `pool X`, `worker X`, `tier X`,
  `variable set X`, `variable X`, `hook X`, …), a user by their email.

CSV columns: `created_at, actor_email, action, target_kind, target_id, target_label, context` —
`actor_email` holds the actor label above (the email for a user, `system` / `worker <name>` /
`webhook` otherwise, never empty), `target_label` the target label. `context` is the event's
context as JSON (what the list endpoint returns to the same admins): the "who" of a system action
lives there, e.g. the approver of a rollout's auto-confirmation (§21.5).

Filtering by stack or environment goes through `target_kind`/`target_id`; there is no `stack=` /
`environment=` filter. `target_kind=environment&target_id=<env>` returns the environment's own
events **and** those of its runs (`target_kind=run` for a run of that environment) — what the
environment's Activity tab needs.

/audit page (filterable global journal), Activity tab per env (recent applies: who/when/commit/summary/logs), per-user view.

---

## 7. Worker protocol

### 7.1 Registration and heartbeat

```
POST /worker/v1/register   (Bearer pool_token | Bearer stkl_ launch token, §7.6) { "name", "labels"?, "version"?, "runner": "local"|"docker"|"isolated", "tools"? } → worker_id + worker_token
POST /worker/v1/heartbeat  (20 s) { "in_flight": N, "capacity": M, "job_ids": [...] } → { "commands": [{"id": ..., "type": "diagnostics"|"cancel_job", "payload": ...}] }
POST /worker/v1/commands/{id}/result   { "status": "done"|"failed", "result": {...} }
POST /worker/v1/deregister (Bearer worker_token) → 204
```

**Deregistration.** An agent that exits cleanly (a drain finished, or a one-shot worker's end — exit 0) stops heartbeating, then calls `POST /worker/v1/deregister`: the worker is `offline` at once instead of after 60 s of silence (§3.7), so the apply affinity hold no longer waits for it (§7.2). Idempotent (an offline worker stays offline, 204). A one-shot worker's launch (§7.6) moves `registered → done` in the same transaction — also when the worker was already offline (silent) by then. It touches none of the worker's runs: a job still executing there is reaped by the `worker_lost` rules (§3.7). Best effort on the agent side: one short call (5 s), a failure logged (`agent.deregister_error`), never holding the exit up — the worker then goes offline after its silence as before. A later heartbeat or registration brings the worker back online.

**One-shot agent (§7.6).** `STACKD_ONE_SHOT=true` (`true`/`1`, `false`/`0`/unset; anything else refuses to start) makes the agent a disposable worker that runs **one job**, then exits. Settings: `STACKD_LAUNCH_TOKEN` — the launch's single-use `stkl_` registration token, used instead of `STACKD_POOL_TOKEN`; required, and the agent refuses to start on a token without the `stkl_` prefix (and on a launch token without `STACKD_ONE_SHOT`); `STACKD_ONE_SHOT_IDLE_SECONDS` (default 120) — how long it waits for its job; `STACKD_MAX_CONCURRENT_JOBS` is forced to 1. Lifecycle:

1. **Register once** with the launch token. A refusal is final — a `401` (the token is consumed, rotated out, expired, or its launch failed) or a `403` (`runner_not_allowed`, §7.4) — the agent exits **non-zero** at once, without the long-lived worker's 5-minute retry. A transient failure (transport error, `5xx`, `429`) is retried with the usual backoff, within `STACKD_ONE_SHOT_IDLE_SECONDS`; past it, exit non-zero (the launch is failed `worker_never_registered` by the scheduler).
2. **Claim** (long-poll, `wait` ≤ what is left of the budget) until exactly one job is handed out; none within `STACKD_ONE_SHOT_IDLE_SECONDS` of the registration → deregister, exit **0**. No claim after the job.
3. **Run the job**, which reports its end as on any worker, then the clean exit: heartbeat stopped, deregister (its launch `done`), exit **0** — whatever the job's outcome.

A first SIGTERM during the job is the drain above (a second, or the drain timeout, stops it: exit 1, no deregistration). A one-shot worker **never registers again**: its client keeps no token to renew with, so a `401` on a claim (its row deleted, its worker token expired — 24 h, far past a job) or a final refusal ends it, exit non-zero, without deregistering. Log events: `agent.one_shot_claimed`, `agent.one_shot_done`, `agent.one_shot_idle`, `agent.one_shot_register_refused`, `agent.one_shot_register_timeout`, `agent.one_shot_lost` (the launch token itself is never logged).

**Version compatibility (worker ↔ API).** The worker protocol (`/worker/v1`) evolves **additively**:
a new claim-payload field is optional for the agent, a new event or report field is optional for
the API, and a field's meaning never changes within `v1` (a breaking change would be `/worker/v2`,
served alongside `v1` for one release). Hence the upgrade order: **API first, then the workers** —
an API serves the agents of the previous release; an agent newer than its API is not supported.
Where an older payload lacks a field a newer agent needs, the agent **fails closed** (e.g. a missing
`cred_phase` gets the apply budget, §4.3). The agent sends its `version` (its package version) at
every registration; it is shown on the Workers page to spot a lagging host.

**Retries.** A failed registration (the API not up yet) or claim (a transport error, a 5xx) is retried after a capped exponential backoff with jitter — 1 s doubling up to max(`STACKD_HEARTBEAT_INTERVAL`, 60 s), each delay between half and all of its step — reset by the next success, so a fleet that lost the API does not come back in lockstep. A registration refused with 403 is retried every 5 min (§7.4).

**Labels.** The agent sends its own labels from `STACKD_WORKER_LABELS`: comma-separated `key=value` pairs (`tier=prod,region=eu-west-3`; blanks trimmed, values are strings, unset or empty = none). A malformed entry (no `=`, an empty key) or a key set twice refuses to start the agent. The API stores the worker's effective labels — the worker's, the pool's on top, the pool winning on a shared key (§3.7) — which the claim matches environments against (§7.2), within the pool's space only. They are recomputed on every (re-)registration: a changed `STACKD_WORKER_LABELS` takes effect when the agent restarts.

Heartbeat = downstream command channel. No incoming connection. It carries `diagnostics` and `cancel_job` (payload `{job_id}`, cancelling an executing run, §4.1): the agent keeps a registry of its running jobs, flips the job's cancel token — the job's own thread interrupts its subprocess with SIGINT (the `local` and `isolated` runners signal the process group; the `docker` runner signals the container, whose init forwards it), then SIGKILL if it is still running after `STACKD_CANCEL_GRACE_SECONDS` (default 120) — and answers the command with `{job_id, running_here}`. A cancel that beats the job's registration is remembered and applied when it registers. Once an apply has exited 0 the token is disarmed: a later stop no longer interrupts the job (outputs, `after_apply` hooks). The worker reports the end with the job event `job_canceled` (§7.3), refused with 409 unless a cancel was requested. **In-flight count (Phase E)**: the worker reports the number of jobs it is currently executing; the API sets `status = busy` when it is > 0, `idle` when 0 (the worker is authoritative, which also flips a finished worker back to idle). `capacity` (the worker's `STACKD_MAX_CONCURRENT_JOBS`) is advertised for the scheduler to reason about; not persisted this phase (no schema change). A heartbeat with no body is just a liveness ping. **Job listing**: `job_ids` are the ids of the jobs the agent is running (registered at the claim, until their end is reported); an executing run of the worker left out of 2 heartbeats in a row is failed `job_not_running` (§3.7). Optional: an agent that predates it sends none, and its runs are only reaped when it goes offline.

**Command delivery** is at least once: a command is `sent` with `sent_at` and an `attempts` count; one still without a result **90 s** after it was sent is delivered again on the next heartbeat, up to **3** deliveries, after which it is `failed` (`{"error": "no result from the worker after 3 deliveries"}`). The agent handles both commands idempotently — a repeated `cancel_job` re-requests an already requested stop and answers again; a `diagnostics` delivered while the same command is still being collected is skipped. The agent handles each command on its own (one failing never drops the others), collects diagnostics on a thread of its own (its subprocesses never delay a beat), and gives each heartbeat-thread call (the beat, a command's result) a 10 s timeout, well below the offline threshold.

**Diagnostics.** A read-only bundle an admin asks for (`POST /api/v1/workers/{id}/diagnostics`, §12). It shows the tool versions the agent declares (`tools`, §7.4) and, on the `docker` runner, the job containers, listed through the Docker Engine API (no docker CLI, as for the jobs).

**Worker concurrency (Phase E).** `STACKD_MAX_CONCURRENT_JOBS` (default `1` = today's serial behaviour) bounds the in-flight jobs a single worker runs at once, each on its own thread (the heartbeat thread is already independent). The claim stays one-run-at-a-time on the wire; the API's `SELECT … FOR UPDATE SKIP LOCKED` (§7.2) and the one-active-run-per-env partial unique index (§3.5) keep concurrent claims safe — **concurrency is across different environments only**. Same-env races are still guarded by the state-backend lock (§11.2).

**Drain (agent shutdown).** The first SIGTERM or SIGINT puts the agent in drain: it starts **no new claim** — a long-poll already in flight is let through, and a job it returns is run, never dropped (the run is claimed: dropping it would leave it to the `worker_lost` reclaim) — keeps heartbeating (the worker stays online, `cancel_job` still reaches its jobs), lets the jobs in flight run to their end and report, then exits **0**. Past `STACKD_DRAIN_TIMEOUT_SECONDS` (default **1200** = the default apply window, `stackd_apply_timeout_seconds` 15 min + `stackd_apply_lost_grace_seconds` 5 min: an apply started just before the signal can use its whole budget, and past that window the API reclaims the run anyway, §3.7), or at once on a **second** signal, the agent stops what is still running through the cancel path above (its tokens requested with the shutdown as their only source — a job claimed after that is stopped before its first command — SIGINT, SIGKILL after `STACKD_CANCEL_GRACE_SECONDS`), waits up to that grace + 30 s for the jobs to report, and exits **1**. A job stopped only by the shutdown reports **`job_failed`** with `error = "worker_shutdown: …"` (no `job_canceled`: nobody asked the API to cancel the run, and the API refuses it, §7.3); a job also cancelled by a `cancel_job` still reports `job_canceled`; a disarmed apply finishes its bookkeeping. A job that has still not ended by then is abandoned to the `worker_lost` reclaim. Events (agent log): `agent.drain_started`, `agent.drain_finished`, `agent.drain_timeout`, `agent.drain_forced`, `agent.drain_stopped`, `agent.drain_abandoned`. **The timeout never cuts an apply short**: a running job holding apply credentials (an apply, a mutating command) is let run until its claim + the apply budget its claim carries (`apply_timeout_seconds` — an operator may raise it past the default) + 300 s, when that is later than the drain timeout; a second signal still stops it at once. The process manager must allow max(drain timeout, apply budget + 300 s) + cancel grace + 30 s before killing the agent (compose `stop_grace_period` — `STACKD_WORKER_STOP_GRACE` in the production compose —, `docker stop -t`, Kubernetes `terminationGracePeriodSeconds`).

### 7.2 Claim (long-poll)

```
POST /worker/v1/jobs/claim?wait=25        # wait capped at stackd_claim_max_wait_seconds (30)
→ 204 if nothing (or the claimed run just failed closed at claim: §9.3, §10, §15.2, below)
→ 503 problem+json, retryable: true — a transient failure to build the job (workload token not
       signable right now, §3.11; the database: code=db_unavailable; GitHub, for a stack on the
       GitHub App: code=github_unavailable, §18.2): the claim is undone, the run keeps its state
       and gets a claim backoff (below); poll again
→ 200 {
    "job_id": "...",                       # = the run id
    "phase": "plan" | "apply" | "command", # JOB type (what the agent executes) — do not confuse
                                           # with the fine-grained phases of the run (§4) or of the
                                           # logs (§5): a "plan" job covers preparing+planning+
                                           # checking, an "apply" job applying, a "command" job
                                           # (§4.3) preparing+running
    "cred_phase": "plan" | "apply",        # CREDENTIAL phase of the job: "apply" iff it holds
                                           # apply credentials — an apply job or a MUTATING command
                                           # (§4.3); a plan job or a read-only command → "plan".
                                           # Picks the OIDC role (§10.2), the state-token TTL and
                                           # scope (§11.2), and the agent's time budget for a
                                           # command (absent/unknown → the agent assumes "apply")
    "apply_timeout_seconds": 900,          # hard budget (§4.2, `stackd_apply_timeout_seconds`):
                                           # the agent kills `apply`, and a cred_phase=apply command,
                                           # past it
    "refresh_only": false,                 # true for a drift run (§19): plan with -refresh-only
    "destroy": false,                      # true for a destroy run: plan with -destroy (the saved
                                           # plan carries it to the apply)
    "save_plan": true,                     # plan job of a tracked/destroy run: upload plan.tfplan
                                           # when the plan has changes (§7.3); false for a proposed
                                           # run (never applied), an apply or a command job
    "plan_options": {"targets": ["aws_s3_bucket.logs"], "replace": ["aws_instance.web"]},
                                           # §3.5: plan job of a tracked/destroy run only, else null
                                           # (an apply job applies the saved plan: never re-plans)
    "command": {"name": "state rm", "args": ["aws_s3_bucket.old"]},   # command jobs only, else null
    "unreviewed_code": false,              # true for a pull request's run: the worker's plugin cache
                                           # learns nothing from it (§7.4); absent → taken as true
    "environment": { "id", "name": "prod", "stack_name": "core-network",
      "repo_url", "commit_sha", "branch", "project_root",
      "tool": "opentofu" | "terraform", "tool_version" },
                                           # commit_sha null (plan job only): the agent clones the
                                           # head of `branch`, reports the SHA (§7.3) and the API
                                           # pins the run to it; an apply job always gets the pinned
                                           # full SHA and clones exactly it (no SHA → refused)
    "repo_credentials": { "kind": "none" | "token" | "deploy_key",
                          "token": "<decrypted, memory TTL>",          # kind=token, if set
                          "ssh_private_key": "<decrypted, memory TTL>" },  # kind=deploy_key, if set
                                           # → the clone and `init` only, never a hook (§7.4, §8.3);
                                           # kept for a proposed run (§13)
    "env": { ... },                        # environment-kind variables, resolution
                                           # sets→stack→env (§3.4)
    "sensitive_env": { ... },              # sensitive environment-kind variables — never logged,
                                           # never given to repo hooks (§8.3); always empty for a
                                           # pull request's run, which gets no secret at all (§13)
    "tfvars_json": { ... },                # terraform variables (JSON), with the dependency
                                           # inputs / mocks (§9.3) merged in — none sensitive for
                                           # a pull request's run (§13)
    "hcl_tfvars": { "tags": "{ team = \"core\" }" },  # hcl-typed variables, written verbatim (§3.4)
    "mask_values": [ "..." ],              # literal secrets the agent masks in ALL logs (§5.1):
                                           # sensitive values, state/OIDC tokens, the repo token
                                           # raw and percent-encoded (its form inside a URL), the
                                           # deploy key whole and each base64 line of ≥ 16 chars
                                           # (logs are masked line by line)
    "hooks": {                             # §8: PLATFORM hooks by stage — the agent appends the
                                           # repo's .stackd.yml hooks after them
      "after_plan": [ {"id": "...", "name": "infracost", "command": "...", "on_failure": "warn",
                       "source": "platform", "scope": "stack" | "environment"} ]
    },
    "repo_hooks_at_apply": false,          # the env tier's flag (§8.3): may repo hooks run at
                                           # before_apply/after_apply? absent → false on the agent
    "backend": { "type": "http", "address": ".../state/v1/<env_id>",   # managed state (§11),
                 "lock_address", "unlock_address",                     # else null; no lock_* keys
                 "lock_method": "LOCK", "unlock_method": "UNLOCK",     # for a `ro` token (§11.2)
                 "username": "env", "password": "<state_token scoped+TTL>" },
                                           # → handed to tofu ONLY, as TF_HTTP_ADDRESS/…/
                                           # TF_HTTP_PASSWORD env vars, never -backend-config
                                           # (tofu persists those in .terraform/ and in the saved
                                           # plan); hooks never get them; inherited TF_HTTP_* dropped
    "backend_config_file": null,           # unmanaged state only (§11.3): -backend-config=<file>
    "backend_config": null,                # unmanaged state only (§11.3): -backend-config=k=v
    "observe_state": false,                # §19.7: read the state's serial/lineage (`state pull`)
                                           # and report them (`state_observed`, §7.3) — unmanaged
                                           # state, reviewed code only: a tracked/destroy/drift
                                           # plan, an apply, a mutating command; absent → false
    "var_files": ["envs/prod.tfvars"],     # §3.4, managed state or not: the repo's tfvars files,
                                           # relative to project_root, in order → -var-file= on
                                           # the plan and import/refresh, Stackd's files after them
    "cloud_credentials": {                 # §10: the env's cloud_integration merged over its
                                           # space's aws_profiles (§10.6); null with neither
      "provider": "aws",
      "oidc_token": "<signed workload JWT>",
      "bounds_job": true,                  # §7.4: the token's expiry is part of the job's
                                           # deadline; false: a plan with the space's profiles only
      "role_arn": "arn:aws:iam::123:role/stackd-prod-plan",   # default role of the
                                           # cred_phase; null: named profiles only (§10.6)
      "region": "eu-west-1",
      "profiles": {                        # named profiles (§10.6), the cred_phase's role each;
        "tfstates": { "role_arn": "arn:aws:iam::456:role/stackd-tfstates-plan",   # {} if none
                      "region": null }
      },
      "state_profile": "tfstates"          # §10.6: unmanaged state only (null when managed or
    },                                     # unset) → init's last -backend-config=profile=…
    "resolved_inputs": { "TF_VAR_vpc_id": "vpc-0abc..." },          # informational: already
    "mock_inputs": { "TF_VAR_nlb_dns": "mock.example.internal" }    # in tfvars_json (§9.3)
  }
```

Three distinct notions, never to be conflated (CLAUDE.md §7): the **job phase** (`phase`, the execution type), the **credential phase** (`cred_phase`, which credentials the job holds — the single definition is `holds_apply_credentials(run)`, shared with the worker-lost reclaim cutoff §7.5), and the **run state** (§4, the fine-grained `preparing`/`planning`/… the run moves through, which the logs also use as their phase). A plan or apply job's credential phase equals its job phase; a command job's depends on the command. The agent never re-derives the credential phase from the command name: it reads `cred_phase`.

Atomic claim:

```sql
WITH next AS (
  SELECT r.id FROM runs r
  JOIN environments e ON e.id = r.environment_id
  JOIN stacks s ON s.id = e.stack_id
  WHERE r.state IN ('queued','confirmed')
    AND s.space_id = :pool_space_id -- the space of the worker's pool, below
    AND (r.claimable_after IS NULL OR r.claimable_after <= now())   -- claim backoff, below
    AND NOT e.locked
    AND e.labels <@ :worker_labels
    AND ...                         -- the worker has the stack's tool version (§7.4)
    AND (r.state = 'queued' OR ...) -- apply affinity, below
    AND NOT EXISTS (...)            -- no other active run on the env
  ORDER BY (r.state = 'confirmed' AND r.worker_id = :wid) DESC,   -- affinity: the apply
           r.is_drift, (r.bulk_plan_id IS NOT NULL),               -- prefers the worker of
           r.created_at                                            -- the plan; drift last (§19)
  FOR NO KEY UPDATE OF e SKIP LOCKED LIMIT 1
)
-- then transition(run, preparing | applying) with worker_id=:wid, claimed_at=now() (§4.2)
```

**A pool serves its own space only.** A worker claims only the runs of stacks in its pool's space (`s.space_id = pool.space_id`): labels route **within** a space, never across two. A run whose labels match only another space's workers stays queued, `no_compatible_worker` (§12). The on-demand demand (§7.6) uses the same filter.

**The real concurrency guard is the unique index `one_active_run_per_env` (§3.5), not `SKIP LOCKED`.** Two workers claiming two **distinct** `queued` runs of the same env select different rows: `SKIP LOCKED` does not serialize them against each other, and the `NOT EXISTS (active run)` is true for both (none active yet). Both `UPDATE → preparing` go ahead; the second violates the partial unique index. Two protections, **both** to be applied:

1. **Serialize per env**: the `SELECT ... FOR NO KEY UPDATE` also locks the corresponding `environments` row (`JOIN environments e ... FOR NO KEY UPDATE OF e SKIP LOCKED`), so that only one claim per env progresses at a time; the others skip the locked env and take another run. `NO KEY`: a row inserted meanwhile that references the env (a new run — its foreign-key check takes `FOR KEY SHARE`) does not wait for the claim to commit; an env deletion (`FOR UPDATE`) still does.
2. **Safety net**: the violation of `one_active_run_per_env` is **caught** (SQLSTATE `23505`) and treated as "nothing to claim" → `204`, the worker re-polls. This is the correctness guarantee; the lock above is only an optimization to avoid discarded work. A lock not available (`55P03`, e.g. a rollout member whose rollout row is busy — taken `NOWAIT`, §21.3), a deadlock (`40P01`) or a serialization failure (`40001`) gives way the same way.

Apply affinity: a `confirmed` run is reserved for its originating worker for **60 s** (`stackd_apply_affinity_seconds`; `AND (r.worker_id = :wid OR r.confirmed_at < now() - interval '60 seconds' OR <the plan's worker is offline or gone>)` on confirmed runs). Past that delay (dead or saturated worker), any compatible worker takes it — at once when the plan's worker is `offline` (deregistered on a clean exit, §7.1, or silent past the offline threshold, §3.7) or deleted: nobody to hold the apply for. The queue reports `apply_affinity_hold` under the same rule. While the plan's worker is online, the `ORDER BY` still puts its own apply first when it polls. Any worker can take the apply: it needs nothing from the plan worker's workspace — it downloads the run's **saved plan** from the API (§7.3) and applies exactly it. There is **no re-plan** on the apply path: no saved plan → the apply fails.

**Long-poll.** `wait` (seconds, capped server-side at `stackd_claim_max_wait_seconds`, default 30 —
below the agent's HTTP timeout) is spent re-trying the candidate selection every 2 s. Between two
attempts the claim's transaction is **ended**: a waiting poll holds no database connection, so idle
workers never starve the API's pool (sizing: [workers & scaling](guide/workers-and-scaling.md#database-connections)).

**Building the job.** Once the run is moved to `preparing`/`applying`, the claim builds its payload
(variables, external secrets §15, dependency inputs §9.3, the workload token §10) in a savepoint
(§3.11) and commits the claim and what the build staged together — a job is never handed out without
its audit events, and a failed build leaves nothing of them. The worker's own row (`status = busy`) is
written at that commit only, so the build's external calls (secret fetches, KMS) never hold the lock
the worker's heartbeat and worker-lost detection (§7.5) take. A failed build is one of:

- **transient** — a workload token not signable right now (§3.11), GitHub unreachable, rate-limited
  or in error while minting the job's repo token (`github_unavailable`, §18.2), or the database (no
  pooled connection, a connection lost, a lock or statement timeout, a deadlock, the server shutting
  down): the claim is undone — the run keeps its state, an approved apply its approval — and gets a **claim
  backoff**: `claimable_after = now() + min(300 s, 10 s × 2^claim_attempts)`, `claim_attempts + 1`.
  The candidate selection skips it until then, so the runs queued behind it keep being claimed; a
  later successful claim resets both. `GET /queue` reports such a run as `claim_backoff` with its
  `claimable_after` and `claim_attempts` (§12). The worker gets **503** `retryable: true`. Not a state change
  (no `transition()`, no audit; logged `worker.claim_deferred`);
- **anything else** fails the run closed (`→ failed`, `run.apply_failed`), the worker getting **204**:
  an unresolvable dependency (§9.3, `reason: dependency`), external secret (§15.2, `secret`) or
  workload token (§3.11, `oidc`), a repository the GitHub App cannot read (§18.2, `repository`,
  `run.error = github_app:<code>: <detail>`), or an **unexpected error** — e.g. a stored secret that no longer
  decrypts, a bug — `reason: internal`, `run.error = job_build_failed:<exception type>` (the type
  only: a message may carry a value; the stack goes to the server log, `worker.claim_build_failed`).
  A run whose job cannot be built never stays at the head of the queue failing every poll.

### 7.3 Events and artifacts

```
POST /worker/v1/jobs/{id}/events
  { "event": "phase_started"|"phase_finished"|"job_failed"|"job_canceled",
    "phase": "...", "exit_code": 0,
    "result": { "has_changes": true,
                "summary": {"add": 2, "change": 0, "destroy": 0, "import": 0, "forget": 0, …},
                "checks": [{"name":"infracost","status":"warn","detail":"...","stage":"after_plan"}] } }
  phase_started(planning) carries "result": {"commit_sha": "<full SHA checked out>",
      "commit_message": "<first line, ≤ 200 chars>", "commit_author": "<name, ≤ 100 chars>"} —
      the last two masked by the agent like the logs (§5.1)
  summary (§3.5): every counter of tofu's `change_summary` event — `remove` as `destroy`,
      `import`, `forget`, and any other one under its own name (Terraform's `action_invocation`,
      `action_fail`) — plus `forget` counted from the plan JSON when the tool reports none
      (Terraform); each of add/change/destroy/import/forget always present (0 by default). A
      rollout's gate fails closed on a missing one (§21.5)
  job_failed carries "result": {"error": "<masked reason>", "checks": [...]} — the checks of the
      stages that ran (§8.3); "phase" = where it failed (a stage, init, plan, apply, command);
      no "error" for a failing check (the run's error is then the phase); a command job, which
      runs no hook, sends only "error"; 409 unless the run is in a state a worker executes
      (preparing, planning, checking, running, applying) — a late or duplicate report on a plan
      awaiting a human, a confirmed or a terminal run is stale
  phase_finished of an apply job carries "result": {"checks": [...], "outputs": {...},
      "outputs_complete": true} — `outputs_complete` only when `output -json` succeeded (§9.1)
  phase_finished of a command job carries "result": {"command": "<name>"}
  job_failed(after_apply) carries "result": {"checks": [...], "outputs": {...},
      "outputs_complete": true}   # §8.3: the apply went through, an after_apply hook failed →
      # outputs recorded (§9.1), drift cleared (§19), no cascade
  job_canceled carries "result": {"checks": [...]} — the job stopped on a stop request (a
      user's, or a closed PR's, §4.1/§18.3); 409 unless `runs.cancel_requested_at` is set

POST /worker/v1/jobs/{id}/events
  { "event": "state_observed", "result": {"serial": 42, "lineage": "<uuid>", "baseline": false} }
      # §19.7: the state as the job found it (baseline=false, after init) or left it (baseline=true,
      # after the apply / mutating command); serial and lineage both null for an empty state.
      # Changes no run state. 409 unless the run is executing (as job_failed) and its job was handed
      # `observe_state` (unmanaged state, reviewed code); baseline=true also needs a job holding
      # apply credentials. 400 on a malformed pair (serial an integer ≥ 0, lineage ≤ 64 chars of
      # [A-Za-z0-9-], both set or both null). Never anything else of the state

PUT /worker/v1/jobs/{id}/artifacts/plan.tfplan | plan.json | outputs.json | errored.tfstate
GET /worker/v1/jobs/{id}/artifacts/plan.tfplan          # the apply job's saved plan
```

**Agent retries.** Every worker→API call retries a transient failure — a transport error, `5xx`, `429` (honouring `Retry-After`) — with exponential backoff and jitter (0.5 s doubling, capped at 15 s) for up to 60 s, then raises; any other `4xx` is final. Requests time out after 30 s (connect 10 s; artifacts 120 s; the claim its `wait` + 30 s). The **claim** is not idempotent (a claim whose answer was lost has handed the worker a run): it retries only what the API provably never processed — a connection never made, `503` (the claim was undone, §7.2) and `429`. Events, logs (idempotent on seq, §5.1), artifacts (`PUT` replaces, `GET` reads — a `503` while the object store is unavailable is retried, then the apply fails closed), heartbeats, command results and registration are safe to repeat. A terminal event (`phase_finished`, `job_failed`, `job_canceled`) repeated after an attempt that may have been processed (sent, answer lost, or a `5xx` other than `503`) takes a `409` "Job not executing" / "Illegal transition" as its acknowledgement — never "Not your job". On a `401` the agent re-registers, re-reading `STACKD_POOL_TOKEN_FILE` first (a rotated pool token applies without a restart). **A job that changed the infrastructure is never reported as failed because its report did not get through**: once an apply has exited 0 (or a command has run), its report (`phase_finished`, or `job_failed(after_apply)` with the outputs) is retried every 10 s for as long as its apply window lasts — claim + `apply_timeout_seconds` + 300 s, as the drain's hold (§7.1) — and, if still not delivered, given up with `agent.report_lost`: the run is left to the API (`worker_lost`, §3.7), never turned into a `job_failed`. The `outputs.json` copy is best effort (the report carries the outputs).
**Errored state.** When tofu cannot persist the state at the end of an apply or a mutating command (a refused or failed write: an expired token, the backend unreachable), it writes it to `errored.tfstate` in its working directory — the only record of what it changed. Before the workspace is removed, and before the job's end is reported, the agent uploads it (`PUT …/errored.tfstate`): a regular file the command wrote or changed only (never one that was there before it, never through a symlink, never a FIFO), byte for byte, never logged. The API accepts it from the run's worker while the job holding apply credentials executes (`applying`, or `running` a mutating command; `409` otherwise), capped at 64 MiB (`413`), empty → `400`; it encrypts it like the saved plan (AES-256-GCM, app key, AAD bound to its key) under `artifacts/{run_id}/errored.tfstate` and audits `run.errored_state_saved`. It is **kept** once the run is terminal (unlike the saved plan): an operator recovers it and pushes it to the state backend (§11.4) before any other run of the environment. When the upload fails, the agent keeps the file on the worker (`<STACKD_WORKSPACE_ROOT>/.errored-state/<run_id>-<epoch>.tfstate`, `0600`, outside any job workspace) and the run's log says where; either way the run's log says it was saved, never its content.

**Saved plan.** What a human confirms is the plan file the plan job made, and the apply applies exactly that file (`tofu apply plan.tfplan`) — never a fresh plan:

- **Upload** (`PUT …/plan.tfplan`, worker-authenticated, the run's worker only): accepted only for a `tracked`/`destroy` run (`409` for a proposed or command run) and only during its plan job (`preparing`/`planning`/`checking`, checked under the run's row lock — `409` afterwards: once planned, the reviewed plan is frozen, for every worker). Capped at 64 MiB (`413`, also while streaming), empty → `400`. The API encrypts it (AES-256-GCM, app key, AAD bound to its S3 key — a plan file holds the run's variable values in clear, sensitive ones included), stores it under a key of its own, `artifacts/{run_id}/plan-<uuid7>.tfplan` (§11.3), and records the key on the run (`runs.plan_artifact_key`). The upload to S3 happens **before** the run's row lock is taken — no DB connection or row lock is held while up to 64 MiB is encrypted and stored — and the phase check is repeated under that lock: an upload refused there is deleted, and since every upload has its own key, a late one never overwrites the reviewed plan's object. A retried upload during the plan job replaces the run's pointer; the object it replaces is deleted once that transaction commits. The agent makes the plan file outside the checkout, reads it right after `plan`/`show`, deletes it and uploads those bytes **before any `after_plan` hook** (a repo hook can neither swap what gets applied nor read it, §8.3).
- **Download** (`GET …/plan.tfplan`): only by the worker holding the run, only while the run is `applying` (`409` otherwise — not even the worker that planned it before the apply claim). No saved plan / object missing (S3 answers `NoSuchKey`) → `404`; S3 not answering (throttled, 5xx, access denied, timeout) → `503` problem+json `Object storage unavailable` — a transient error is never reported as a missing plan; integrity failure (wrong key, tampered or moved blob) → `500`. Never anything else in its place.
- **Apply job**: clone the pinned commit, download the saved plan — on any refusal or error the job **fails closed** (`saved plan unavailable, not applied: …`), before `init` and the `before_apply` hooks —, put the plan's own dependency lock file (`.terraform.lock.hcl`, which the plan file carries) in place of the checkout's, `init` — which so installs the provider versions the plan was made with, even when the repository commits no lock file and a newer version came out since —, then `before_apply` hooks (a failing `fail` check fails the job here: nothing is applied, §8.3), write the plan (`0600`, replacing whatever the checkout has at that path, never through a symlink), `apply -input=false -json plan.tfplan` with the run's tfvars present for that command only, delete the file (the `after_apply` repo hooks never see it). tofu itself refuses a saved plan whose state moved since (`Saved plan is stale`) or whose inputs changed (`Mismatch between input and plan variable value`): the run fails with tofu's detail and "trigger a new plan".
- **Files the plan creates** (`data "archive_file"`, `data "external"`…). The apply doesn't read those data sources again and starts from a fresh clone, so these files travel with the plan: the agent compares the checkout before and after `plan` (regular files created or changed, anywhere in the repository and in the modules `init` downloaded, never through a symlink, never `.git`, the providers or the run's own variable files) and adds them to the plan's zip under `stackd-files/`, entries tofu and terraform ignore. They are so stored, encrypted, frozen and deleted with it. They are read before any `after_plan` hook and written back after the `before_apply` hooks, right before the apply: a hook changes neither. When they can't be saved (the plan would exceed 64 MiB, or is encrypted by the tool), the run gets a `plan_files_not_saved` warning in its checks; when they can't be written back, nothing is applied. Not carried: what a hook creates, and files written outside the checkout.
- **Retention**: deleted once the run is terminal (§11.3).

**Commit pinning.** The plan job reports the full SHA it checked out on `phase_started(planning)`. A run triggered without a commit (manual, cascade) is pinned to it; a run whose `commit_sha` is a ref (branch/tag) is re-pinned to the SHA it resolved to; a run already pinned to a full SHA must have checked out exactly that commit — otherwise the API fails it (`commit_mismatch`, audited `run.apply_failed`) and answers `409`. A malformed SHA gets `400`. The apply job is handed the pinned SHA and clones exactly it (shallow `fetch` of that SHA from the authed URL — `origin` itself points at the token-free URL, §8.3 — checkout of `FETCH_HEAD`, verified against `HEAD`), so the apply, its hooks and `output -json` run on the reviewed commit and staleness (§9.6) knows what was applied.

### 7.4 Course of a job on the agent side (pseudo-code)

```python
job = claim()
version = pick(worker_tools, job.environment.tool, job.environment.tool_version)
                                       # before anything runs, clone included: the stack's version
                                       # (exact, or the highest release of a MAJOR.MINOR series)
                                       # must be one this worker has — else job_failed
                                       # "tool_version_unavailable: …" (see "Tool versions" below)
ws = Workspace(job.job_id)
# depth 1. A pinned SHA/ref: `git init` + ONE `git fetch --depth 1 <url> <sha|ref>` + detached
# checkout of FETCH_HEAD (verified) — nothing else is downloaded (no clone of the default branch
# first). A server that serves no commit by its SHA (protocol v0 without
# uploadpack.allowReachableSHA1InWant) gets a full fetch of its branches and tags instead, and the
# commit is checked out if it is among them. Unpinned: `git clone --depth 1 --branch <branch>`.
# Each git command: its own process group, killed past STACKD_GIT_TIMEOUT_SECONDS (default 600),
# a transfer under 1 KB/s for 60 s abandoned (http.lowSpeedLimit/Time), ssh ConnectTimeout=30 and
# ServerAliveInterval=15×4; a stop request (§4.1) interrupts it → job_canceled.
# An apply job without a pinned commit is refused before cloning (§7.3).
ws.git_clone(job.environment.repo_url, job.environment.commit_sha, branch=job.environment.branch,
             token=job.repo_credentials.token,  # unpinned: token in the clone URL, then `origin`
                                       # reset to the token-free URL; pinned: `origin` is the
                                       # token-free URL from the start and the fetch is handed the
                                       # authed URL itself — no token left under .git/ (§8.3)
             ssh_key=job.repo_credentials.ssh_private_key)  # deploy key: on disk only while git
                                       # runs (repo_credentials below)
# repo_credentials(): the git env carrying the stack's credential, for the clone and `init` ONLY
# (§8.3) — never a hook, nor another tofu command:
#   deploy_key → the key written 0600 to <workspace>/repo_ssh_key (the secret area, outside the
#     checkout; fresh, never through a symlink; removed on exit) and
#     GIT_SSH_COMMAND="ssh -i <that file> -o IdentitiesOnly=yes -o BatchMode=yes
#                      -o StrictHostKeyChecking=accept-new -o ConnectTimeout=30
#                      -o ServerAliveInterval=15 -o ServerAliveCountMax=4"
#   token → GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n (git ≥ 2.31):
#     url."<scheme>://x-access-token:<token>@<host[:port]>/".insteadOf = "<scheme>://<host[:port]>/"
#     and, for an https repo, = "git@<host>:" and = "ssh://git@<host>/" — the repo's own host only
#   both → GIT_TERMINAL_PROMPT=0; none → {} (init's env unchanged)
init_creds = lambda: ws.repo_credentials(job.environment.repo_url, job.repo_credentials)
# §3.4: a plan job, or an import/refresh command, checks the env's var files now — each a regular
# file inside the checkout, symlinks followed — else job_failed "var file not found: …", before any
# hook or tofu step. var_file_flags(job) re-checks them and returns the -var-file= flags.
# Managed state (§11): the backend settings and state token reach tofu ONLY, as TF_HTTP_* (tofu_env
# below); the repo gets a bare `backend "http" {}` block. Unmanaged state: `init` gets the env's
# -backend-config file/pairs instead (§11.3).

cloud_env = {} if not job.cloud_credentials else {       # §10 OIDC workload
    "AWS_WEB_IDENTITY_TOKEN_FILE": ws.secret_path("oidc_token"),   # outside the checkout
    "AWS_ROLE_ARN": job.cloud_credentials.role_arn,       # none of these with role_arn null (§10.6)
    "AWS_ROLE_SESSION_NAME": f"stackd-{job.job_id}",
    **({"AWS_REGION": job.cloud_credentials.region} if job.cloud_credentials.region else {}) }
run_env = {**job.env, **job.sensitive_env, **cloud_env}
platform_env = {**worker_env_minus("STACKD_*"), **run_env}   # platform hooks (trusted, §8.3)
tofu_env = {**platform_env, **tf_http(job.backend)}           # runner contract
repo_env = {**allowlisted(worker_env), **job.env}        # repo hooks (§8.3)

# What a tofu command reads from disk that no repo hook may find (§8.3) exists only while it runs:
# the OIDC token and AWS config files (§10.4, §10.6), and — for a command that reads variables — the run's tfvars (`tfvars_json`,
# dependency inputs/mocks merged in, §9.3, and `hcl_tfvars`, §3.4). Written fresh (never through a
# symlink), deleted right after. The token and config files are written around each platform hook the same way.
with_files = lambda tfvars=True: tofu_files(ws, job, tfvars)

hooks = merge_hooks(job.hooks, ws.load_stackd_yml())   # platform first, §8
# stage(name): run its hooks, each under the hook timeout (§8.3); every result (ok/warn/fail) goes
# into `checks` with "stage": name. A failing `fail` hook → report job_failed(phase=name, checks) and
# stop, before the next tofu step. Every job_failed below carries the `checks` gathered so far.

# observe(baseline): only when job.observe_state (§19.7) — `state pull` captured in memory, never on
# disk nor in a log; only serial + lineage are reported (state_observed). Any failure: a warning,
# the job goes on.

if job.phase == "plan":
    write_backend_override(ws)               # `terraform { backend "http" {} }`, managed state only
    report(phase_started, phase="planning", commit_sha=ws.head_sha(),   # the API pins the run
           commit_message=mask(first_line), commit_author=mask(name))   # §7.3
    stage("before_init")
    with with_files(), init_creds() as git_env:
        run(tf, "init", "-input=false", env={**tofu_env, **git_env})   # module downloads
    observe(baseline=False)                  # the state as Stackd finds it, before the plan
    stage("after_init"); stage("before_plan")
    # plan/apply run with -json: the agent streams each event's human @message to the log (masked)
    # AND collects the structured events — the `change_summary` event gives the authoritative
    # add/change/destroy counts and `diagnostic` events surface the real error as the run's `error`.
    plan_file = ws.private_path("plan.tfplan")             # outside the checkout (§8.3)
    with with_files():
        code, events = run_json(tf, "plan", "-input=false", "-json", "-detailed-exitcode",
                                f"-out={plan_file}", *(["-destroy"] if job.destroy else []),
                                *var_file_flags(job),   # §3.4: repo files, then Stackd's, or none
                                *(["-refresh-only"] if job.refresh_only else []),   # drift, §19
                                *[f"-target={a}" for a in job.plan_options.targets],  # §3.5, one
                                *[f"-replace={a}" for a in job.plan_options.replace]) # argv each
    # 0 = no changes, 2 = changes; anything else (1 = error, 124 = killed past its time budget, a
    # signal) → job_failed with the reason — never "no changes". apply/commands: any non-zero fails.
    with with_files(tfvars=False):
        run(tf, "show", "-no-color", plan_file)              # the human-readable diff, to the log
        plan_json = run(tf, "show", "-json", plan_file)  # failed, or no JSON object → job_failed
                                                             # ("plan JSON unavailable"), never `{}`
    masked_json = mask_plan_json(plan_json)                  # §8.3
    upload_artifact("plan.json", masked_json)
    saved_plan = read(plan_file) if code == 2 and job.save_plan else None
    delete(plan_file)                                        # before any hook runs
    if saved_plan:
        upload_artifact("plan.tfplan", saved_plan)           # the saved plan (§7.3)
    if hooks.get("after_plan"):
        report(phase_started, phase="checking")
    stage("after_plan")   # checking phase: platform hooks read plan.json = plan_json, then the repo
                          # hooks plan.json = masked_json (§8.3)
    report(phase_finished, has_changes=(code == 2), summary=..., checks=checks)

elif job.phase == "apply":                   # a fresh clone of the pinned commit (§7.3)
    write_backend_override(ws)
    hooks = skip_repo_apply_hooks(hooks) if not job.repo_hooks_at_apply else hooks   # warn, §8.3
    plan = download_artifact("plan.tfplan")  # missing/unreadable → fail closed, NEVER re-plan
    write_lock_file(plan)                    # the plan's own .terraform.lock.hcl (§7.3)
    with with_files(), init_creds() as git_env:
        run(tf, "init", "-input=false", env={**tofu_env, **git_env})   # module downloads
    observe(baseline=False)                  # a write since the plan job is caught here
    stage("before_apply")                    # a failing check → nothing applied
    if deadline.left() < min(job.apply_timeout_seconds, 300):   # credential deadline, below
        job_failed("apply not started: the job's credentials expire in …")   # nothing applied
    write_plan(plan)                         # 0600; removed right after the apply
    try:
        with with_files():                   # the tfvars too: tofu refuses changed inputs (§7.3)
            run(tf, "apply", "-input=false", "-json", "plan.tfplan",   # stale → tofu refuses → failed
                timeout=deadline.cut(job.apply_timeout_seconds))   # a cut budget is logged
    finally:
        preserve_errored_state()             # errored.tfstate → PUT artifact, else kept (§7.3)
        observe(baseline=True)               # whatever the exit (a partial apply writes state)
    cancel_token.disarm()                    # applied: a stop request no longer interrupts (§4.1)
    with with_files(tfvars=False): outputs = run(tf, "output", "-json")
    upload_artifacts(outputs, "outputs.json")
    stage("after_apply")                     # a failing check → job_failed(after_apply) carrying
                                             # `outputs`: recorded, drift cleared, no
                                             # cascade (§8.3)
    report(phase_finished, outputs=outputs, checks=checks,
           outputs_complete=True)            # only if `output -json` succeeded (§9.1)

else:                                        # command job (§4.3): no hooks, no plan/apply phases
    write_backend_override(ws)
    report(phase_started, phase="running")
    with with_files(), init_creds() as git_env:
        run(tf, "init", "-input=false", env={**tofu_env, **git_env})   # module downloads
    observe(baseline=False)                  # observe_state: mutating commands only
    budget = default_cap if job.cred_phase == "plan" else job.apply_timeout_seconds
    # a mutating command, like an apply, is not started with too little left before the deadline
    try:
        with with_files():
            run(tf, *job.command.name.split(),
                *(["-force"] if job.command.name == "force-unlock" else []),  # never prompts
                *job.command.args,                   # verbatim: the API validated and ordered them
                timeout=deadline.cut(budget))
    finally:
        preserve_errored_state()             # a mutating command only (§7.3)
        observe(baseline=True)
    report(phase_finished, command=job.command.name)

ws.cleanup()                                 # in a `finally`, whatever ended the job
# A stop request (§7.1) interrupts the running subprocess (or the next one, before it starts):
# the job ends with report(job_canceled, checks=checks) instead of job_failed.
```

Every tofu subcommand gets `tofu_env` — those that reach the state (`init`, `plan`, `apply`,
`output`, a command) need it, and the two `show` of the local plan file run with it too, so none
of them sees the agent's own settings. `init` alone also gets the repo credential's git env
(`init_creds`): it is the step that downloads modules — `git::` / `git@host:` sources included —
so the private modules hosted next to the stack's repo (on its host, for a token; wherever the
deploy key is granted, for a key) resolve with the stack's own credential. It is also the step that
installs providers: with a plugin cache (`STACKD_PLUGIN_CACHE_DIR`, §7.4 below) `init` alone gets
`TF_PLUGIN_CACHE_DIR`, under the cache's lock. Hooks get the platform env (platform
hooks) or the stripped repo env (§8.3), never the `TF_HTTP_*` settings. Subprocesses without an
explicit budget are capped at 2 h by the agent's watchdog.

**Credential deadline.** A job's short-lived credentials are minted at the claim: the state token
(`rw`: the apply window; `plan`/`ro`: 6 h, §11.2) and the OIDC token (min(`session_duration`, the
phase cap): 30 min for a plan, the apply window for an apply, §10.2). Both are JWTs; the agent
reads their `exp - iat` (nothing else, nothing verified) and anchors it at the moment it received
the claim — a clock skew with the API changes nothing — and the **deadline** is the first to
expire. A token it cannot read counts as the documented window of its credential phase (30 min for
`plan`; the apply budget + 300 s otherwise); a job holding neither (unmanaged state, static
credentials) has no deadline. Nor does the OIDC token of a **plan** whose env has no
`cloud_integration` (`cloud_credentials.bounds_job = false`, §10.6): it is there for the profiles of
the space, which the code may not name, and would cut the plans of every env of the space to 30 min
— the state token still counts. Every step — the runner image pull, `init`, every hook, `state pull`,
`plan`, `show`, `apply`, `output`, a command — gets min(its own budget, the deadline − now − a
**60 s safety margin**), never less than 30 s (an `output -json` after a successful apply still
reads the state inside the margin): what tofu sends as it exits — its last state write, the
`UNLOCK` — must go out with a valid token, and a plan can't run past the 30 min OIDC token of its env's
own integration. The
**apply**, and a mutating command, is **not started** when less than min(its budget, 300 s) is left
by then — the clone, `init`, the state read, the saved-plan download and the `before_apply` hooks
having used the rest: the job fails `apply not started: the job's credentials expire in <n>s …`,
nothing applied, before any infra is touched. Otherwise its budget is cut to what is left, and the
run's log says so. To give a slow preamble more room, raise the API's
`stackd_apply_lost_grace_seconds` (it lengthens the apply window, hence the tokens).

**Orphans at start.** An agent that dies without cleaning up (OOM-killed, SIGKILLed, an abandoned
drain's immediate exit, §7.1) leaves its job containers running tofu with live credentials and its
workspaces (checkout, tfvars, saved plan) on disk. A running job holds an exclusive `flock` on its
workspace directory (`<STACKD_WORKSPACE_ROOT>/<job_id>`), which the kernel releases however the
agent ends. At start, before registering, the agent removes every job container (label
`io.stackd.job`) whose workspace (label `io.stackd.workspace`, which every job container carries)
is under its own workspace root and not locked — forced: killed first — then every workspace
directory there (named by a job id: nothing else under the root is touched) that is not locked.
Ownership is the lock, not the worker's name: several agents sharing a Docker host and a workspace
root never reap each other's live jobs, and an agent whose name changed (a recreated container)
still reaps what its predecessor left. A container without the workspace label (an older agent's)
is left alone. Best effort: a failure is logged, the agent starts anyway (event
`agent.orphans_reaped`, `agent.orphans_error`).

**Tool versions.** A stack's `tool_version` is an exact version (`1.12.0`, `1.12.0-rc1`) or a minor series (`1.12`: the highest *release* of that series a worker has — never a pre-release); anything else (`latest`, `~> 1.12`) is refused at stack create/update (422). The agent declares the versions it can run in `POST /worker/v1/register` (`tools: {"opentofu": ["1.12.2"], "terraform": [...]}`, kept on `workers.tools`): on the `local` and `isolated` runners the `tofu`/`terraform` on its PATH (`<bin> version -json`), on the `docker` runner the keys of `STACKD_RUNNER_IMAGES`. The claim (§7.2) hands a worker only a run whose stack's version it has, and the queue reports a queued run no online worker can take (space, labels and tool version) as `no_compatible_worker` (§12) — or `launching`/`launch_failed` when an `on_demand` pool can (§7.6). The agent re-checks before the job runs anything — clone included — and fails it with `tool_version_unavailable: <tool> <version> is not on this worker (it has: …)` otherwise. An agent that declares no tools (predating the field) is not filtered by the claim, only by its own check; a production API refuses it anyway (it declares no runner either).

**Runner images (supply-chain).** `deploy/images/` builds one image per tool version: the release's checksum file is verified by its signature (OpenTofu: keyless Sigstore, certificate identity = OpenTofu's release workflow for that minor series; Terraform: HashiCorp's GPG key, pinned by fingerprint) and the zip by that checksum file, then the image adds git, ssh, ca-certificates and `jq` (pinned, checksum-verified); non-root (`uid 10001`), no entrypoint. Check tools beyond `jq` (checkov, trivy, infracost) are the operator's to layer on top. `STACKD_RUNNER_IMAGES` maps `"<tool>:<version>"` to an image **pinned by digest** (`<repo>@sha256:<digest>`); the agent refuses to start on a tag, which can be re-pointed.

**`docker` runner.** Each command of a job — every tofu subcommand (`init`, `plan`, `show`, `apply`, `output`, a command run's) **and every hook** — runs in its **own fresh container** of the image `STACKD_RUNNER_IMAGES` names for the job's tool version (pulled by digest when the daemon lacks it), created, started and removed through the Docker Engine API on the local unix socket (`STACKD_DOCKER_HOST`, default `/var/run/docker.sock`; no docker CLI, no SDK). One container *per command* rather than per job: when the command exits, the container is force-removed with everything still running in it, so nothing a command starts — a `setsid` daemon included — reaches a later step (the tfvars and token file tofu reads, the raw plan JSON a platform hook reads). The git clone stays in the agent; the repo credential enters only the `init` container (§8.3): a token as git config in its environment, a deploy key as the `0600` file in the mounted workspace that its `GIT_SSH_COMMAND` names (same path on both sides). ssh in the container resolves the running uid in the image's `/etc/passwd`: a root agent runs it as the images' `uid 10001`, which exists; a non-root agent whose uid the image lacks cannot use a deploy key there.

- **Mounts.** tofu and platform hooks: the job's workspace (checkout, OIDC token and AWS config files while they exist, the deploy key file while `init` runs, the plan job's saved plan), at the same absolute path as on the agent's side, so every path the agent hands a command is valid as is. **Repo hooks: the checkout only** — the token file, the AWS config file, the deploy key file and the saved plan are not even in their filesystem. A containerised agent must therefore see `STACKD_WORKSPACE_ROOT` at the same path as the Docker host does (bind-mount it at an identical path). With a plugin cache (below), its `providers/` directory too, at the same path: **writable for `init` only**, read-only for every other tofu command and platform hook, absent for repo hooks.
- **Provider plugin cache (opt-in).** `STACKD_PLUGIN_CACHE_DIR` (unset: no cache, every job downloads its providers): a directory on the worker's host — outside `STACKD_WORKSPACE_ROOT`, and at the same path in a containerised agent — whose `providers/` is tofu's `TF_PLUGIN_CACHE_DIR`, created on first use (handed to `uid 10001` by a root agent). On every runner. `init` alone gets `TF_PLUGIN_CACHE_DIR` and the writable mount: it is the command that installs providers, and it runs no repo code — the commands that do (a provisioner, `data "external"`, a hook) can't alter a package other jobs will run. `TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE` is dropped from `init`'s env: tofu then uses a cached package only when the job's own dependency lock file records its checksum, else installs it from the registry (verified) — a package is never taken from the cache on trust. **Without a lock file in the checkout**, the worker gives `init` one of its own (`agent/known_providers.py`, kept in `<dir>/known-providers.json`, where no command of a job can write): the versions this worker's `init`s resolved less than 24 h ago, for the constraints the stack had at its last `init` (for a stack it has not seen, the newest of each provider). tofu keeps a locked version that fits, even when the configuration would have got another, so the result is checked: each version given must be the one the registry gave, in the last 24 h, for the constraints `init` wrote in the lock file (the worker's file names a provider nobody needs, which makes tofu write it again); otherwise, or when this `init` fails, the file is removed and `init` runs again as without it. The **checksums never come from a job**, whose checkout can bring its own packages: a package new to the worker is installed once more, by an `init` of the agent's own in an empty directory, on a configuration that names that version only, without the run's variables. Nothing is learnt from a pull request's run (`unreviewed_code`), and the worker steps aside when the run sets `TF_CLI_*` or `TERRAFORM_CONFIG`, or the project root has a `terraform.d`. **Damaged package**: OpenTofu refuses for good a cached package that differs from the published one (an `init` killed while it wrote it is enough); the agent removes it and runs `init` again. Terraform documents the cache as not safe for concurrent installs: each `init` holds an exclusive `flock` on `<dir>/init.lock` (polled; a stop request ends the wait, §4.1), so the `init`s of a worker's jobs — and of the agents of one host sharing the directory — take turns. Not for a directory shared between hosts (network filesystems' locks are not relied on).
- **Hardening, every container.** `CapDrop: ALL`, `no-new-privileges`, not privileged, read-only root filesystem with a `/tmp` tmpfs (`HOME=/tmp`, size `STACKD_DOCKER_TMP_SIZE`, default `1g`), an init process, `PidsLimit` (`STACKD_DOCKER_PIDS_LIMIT`, 1024), optional `Memory` (`STACKD_DOCKER_MEMORY`, no swap beyond it) and `NanoCpus` (`STACKD_DOCKER_CPUS`), optional runtime (`STACKD_DOCKER_RUNTIME`, e.g. `runsc`), network `STACKD_DOCKER_NETWORK` (default `bridge`; the place for an egress allowlist, and it must reach the API's internal URL for the state backend). Never the Docker socket. User: the agent's own uid:gid; a **root** agent hands the workspace to the images' unprivileged `uid 10001` and runs the container as it — once: the checkout is chowned right after the clone (a walk that never follows a symlink), and every file the agent writes afterwards (tfvars, backend override, OIDC token, AWS config, deploy key, saved plan, plan JSON) is created with that owner, so no command re-walks the tree.
- **Environment.** Only what the agent builds for the command: the run's env (and, for tofu and platform hooks, its sensitive env, the OIDC env and, for tofu, `TF_HTTP_*`; for `init`, the repo credential's git env), plus — of the worker's own environment — the proxy settings and the locale, nothing else (no `PATH`, no host `HOME`, no host credential). It travels in the API request body, never on a command line.
- **Image pull.** An image the daemon lacks is pulled by digest (`POST /images/create`), within `STACKD_DOCKER_PULL_TIMEOUT_SECONDS` (default 600) and the job's credential deadline: past it the job fails (`docker pull … failed: timed out after <n>s`). For a private registry, `STACKD_REGISTRY_AUTH_FILE` names a Docker client config file (`config.json` format, re-read at each pull): the `auths` entry of the image reference's registry host (the first path component when it has a `.` or a `:` or is `localhost`, else Docker Hub — key `https://index.docker.io/v1/`, `docker.io` or `index.docker.io`) is sent as the `X-Registry-Auth` header, base64url of `{username, password, serveraddress}` (from `auth` = base64 `user:password`, or `username`/`password`) or `{identitytoken, serveraddress}`; no matching entry → anonymous pull. Credential helpers (`credsStore`, `credHelpers`) are not supported. An unreadable or malformed file refuses to start the agent (its message never quotes the file). The credential is sent to the local daemon on the pull request only: never logged (the agent logs the registry host and whether the pull is authenticated), masked out of any pull error, and never in a job container's environment (the path is an agent `STACKD_*` setting).
- **Timeouts** as on the `local` runner (watchdog → the container is killed → exit 124). stdout and stderr are two streams: each keeps its order, not their interleaving.
- A worker refuses to start on `STACKD_RUNNER=docker` without `STACKD_RUNNER_IMAGES`.

**Reference host (AWS).** `deploy/terraform/aws-ec2-workers` is an example of a dedicated host for the `docker` runner: EC2 instances in an Auto Scaling group, several agents each, IMDSv2 limited to one hop (a job container cannot read the host's role — so never run a worker on a host whose role the API uses, which needs two hops: a job could then sign its own workload tokens, §10), and a termination lifecycle hook that holds a leaving host until its agents have drained (§7.1).

**`isolated` runner (no Docker daemon: ECS Fargate, Lambda MicroVMs).** Each command of a job — every tofu subcommand **and every hook** — runs as a **fresh unprivileged uid**; everything else is the `local` runner's code path: its own process group, the watchdog (exit 124), a stop request (SIGINT to the group, SIGKILL after the grace), the streamed and masked output, the tools declared (the binaries on its PATH) and the env (tofu and platform hooks: the worker's minus `STACKD_*`; repo hooks: the allowlist, §8.3). The git clone stays in the agent, as on `docker`.

- **One uid per command.** Leased from `STACKD_ISOLATED_UID_RANGE` (`first-last`, default `20000-29999`; first ≥ 1000, never `nobody`, at least `STACKD_MAX_CONCURRENT_JOBS` uids), round-robin, never to two commands at once; the gid is the same number, no supplementary group, umask `022`. No `/etc/passwd` entry is needed (the Fargate worker image lists the default range anyway, home- and shell-less: ssh refuses a uid it cannot look up, so a deploy key needs it): `HOME` and `TMPDIR` are per-command directories (`<workspace>/.cmd-<uid>/home` and `tmp`, `0700`, that uid's), removed after. Each agent of a host needs its own range: a lease's sweep kills whatever runs as its uid.
- **Nothing outlives the command.** Before it starts and once it exits, every process of its uid is killed — one atomic `kill(-1, SIGKILL)` from a process running as that uid, then whatever `/proc` still lists — so a `setsid` daemon dies with the rest, and one holding the output pipe can't stall the read. The agent sets `no_new_privs` at start (inherited by every command): no setuid binary lets a command change uid and escape the sweep. What the uid owns in `/tmp`, `/var/tmp` and `/dev/shm` is removed (only its own directories and world-writable ones are searched). A uid whose sweep fails is never leased again by that agent.
- **Workspace: ownership, per command.** Between two commands the job's workspace is the agent's (`0700`). tofu and platform hooks: a `chown` walk hands the whole workspace to the command's uid — the checkout and the secret files present at that moment (the OIDC token and AWS config files, the deploy key during `init`, the tfvars, the saved plan), written `0600` by the agent, so readable by that uid alone, and only while that command runs (written right before it, removed right after, as on every runner). Repo hooks: the checkout only; the workspace stays the agent's, `0711` (traverse-only: no listing, no secret file). The checkout directory is `0700`: another job's command can't reach into it. `init` also gets the plugin cache (`STACKD_PLUGIN_CACHE_DIR`), taken back after it: read-only for every other command (repo hooks included, unlike on `docker`). Once the command's processes are dead, a second walk takes everything back. The walks never follow a symlink and skip a file with other hard links (a link a command made to a file elsewhere is never handed over); a symlink left in the workspace's secret area is removed, and a command that replaced a directory of its working path with a link fails the job. Ownership rather than a shared group: tofu writes its own modes (`0644`, `0600`), and a group would let one command of the job read another's secret files.
- **Privileges.** The agent runs on Linux as root — or with `CAP_CHOWN`, `CAP_DAC_OVERRIDE`, `CAP_FOWNER`, `CAP_KILL`, `CAP_SETGID` and `CAP_SETUID` — its own uid outside the range; otherwise it refuses to start (`STACKD_RUNNER=isolated: …`). Run it under an init (`docker run --init`, ECS `initProcessEnabled`) so the processes it kills are reaped. The workspace root is made traversable by others (`o+x`).
- **What a command still shares.** The kernel, the network namespace (the metadata endpoint included — a Fargate task has no task role; a MicroVM's execution role only ships its logs and ends it, §7.6) and the `/proc` listing (other processes' command lines, not their environment nor memory). The agent's environment and memory belong to another uid and are out of reach. No per-command memory, CPU or pids limit: the task's own apply. ssh refuses a uid without a passwd entry: a deploy key works for the clone (the agent's) but not for `init`'s ssh module downloads, unless the image lists the range in `/etc/passwd`.

**Runner trust contract (Phase C).** The `docker` runner (prod) is the trust boundary: one **ephemeral** container per command (above); the image carries **no long-lived cloud creds**; an optional egress allowlist is enforced via the containers' network. Without a Docker daemon, the `isolated` runner's boundary is one **fresh unprivileged uid** per command (above): nothing a command starts survives it, the secret files are that uid's alone while it runs, the agent's environment and memory are out of reach — but the kernel and the network namespace are shared. What holds on every runner: the OIDC token is written to a `0600` file outside the checkout (`Workspace.secret_file`) only for the duration of each tofu command and each platform hook — never while a repo hook runs (§8.3) — exposed to them via `AWS_WEB_IDENTITY_TOKEN_FILE`; the deploy key likewise (`0600`, `<workspace>/repo_ssh_key`) only while the clone and each `init` run — never while any hook does (§8.3); and the whole workspace is removed in the `finally` `ws.cleanup()`. Repo code also runs inside tofu (`data "external"`, provisioners), and feeds the check tools platform hooks run (their config files in the checkout): on the `local` runner, tofu and platform hooks get the worker's environment **minus the agent's own settings** — the whole `STACKD_*` namespace (the pool token, the API URL, …, and any platform setting a worker host carries) — then the run's `env` and `sensitive_env` and the OIDC workload env (§10.4); tofu also gets, for managed state, `TF_HTTP_*` (§11.2). Everything else a provider may need stays: `PATH` and locale, proxies and CA bundle, `TF_*` (plugin cache, …), provider settings. Repo hooks run untrusted: `sh -c <repo command>` with an allowlisted `repo_env` (§8.3). In production the `isolated` runner is accepted on one-shot workers only (see below): the uid boundary is backed by a task that runs one job and is thrown away, so the kernel and network it shares carry nothing from one job to the next. The `local` runner (dev) with a mounted `~/.aws` is **trusted-dev only** — never prod (`STACKD_ENV=production` requires the `docker` runner, or `isolated` on a one-shot worker, enforced by the API, see below).

**Production runner gate.** The agent declares its runner (`local` | `docker` | `isolated`) in `POST /worker/v1/register`, on every (re-)registration; an unknown `STACKD_RUNNER` value stops the agent at startup instead of falling back to `local`. A production API (`STACKD_ENV=production`) accepts `docker` from any worker, and `isolated` **only from a one-shot worker** — a registration authenticated with a launch token (§7.6), whose task is disposable per job: nothing left in the task outlives that job. It answers **403** `code=runner_not_allowed` to any other registration — `local` always, `isolated` with a pool token, and an absent runner (an agent predating the field) — and audits it (`worker.rejected`, target the pool, context `{name, runner, reason}` — once per pool, worker
name and hour: the agent keeps retrying, slowly — every 5 min — after a 403, logging the refusal); a `/jobs/claim` from a worker whose recorded runner is not allowed by the same rule (`isolated` iff the worker has a `launch_id`) — registered before the API switched to production — gets the same 403. A refused registration with a launch token does not consume it (§7.6); the one-shot agent exits non-zero on the 403 (§7.1). The runner is shown on the Workers page. It is *declared*: it guards against a misconfigured worker, not against a compromised one holding a pool token — the pool token's custody stays the boundary. A production API also refuses to **start** on dev-grade settings: a master key that does not decode to 32 bytes, a `STACKD_JWT_SECRET` under 32 characters, a non-https `STACKD_PUBLIC_URL`, an empty `STACKD_ALLOWED_DOMAINS` (§2.1), a `local` OIDC signer without `STACKD_ALLOW_LOCAL_SIGNER=true` (§3.11) (next to the existing `STACKD_DEV_AUTH` guard).

### 7.5 Periodic tasks (internal scheduler, multi-replica)

The scheduler module (PLAN §2.1) carries background tasks that must run **exactly once** even with several API replicas:

The loop ticks every 10 s. The every-tick tasks run in turn, each with its own session, error handling and time budget (worker_lost 30 s, drift 60 s, OIDC keys 30 s, rollout expiry 60 s, log archiving 120 s): a task that raises or overruns is cancelled, logged (`scheduler.task_failed`, at error level, with the traceback) and counted (`stackd_scheduler_task_failures_total{task}`), and only that run of it is lost — never the other tasks of the tick. Tasks making outbound or long calls never run inside the tick, so they cannot delay `worker_lost` detection: the two outbox dispatchers and the pull requests to plan (§18.3) loop on their own (a full batch is followed straight by the next, otherwise they wait a tick; 300 s budget per drain, 1500 s for the pull requests), and so do the on-demand launches (below), the git staleness poll and the daily retention purge are started as tasks of their own when due (budget: their period; one still running when the next is due skips that one). Stopping the API cancels the loop, which cancels and awaits these tasks; shutdown then waits (≤ 10 s) for the in-flight saved-plan deletions (§11.3) and disposes the DB engine.

**Outbox delivery (notifications, VCS post-back).** Each drain claims up to 20 **due** rows (`sent_at IS NULL`, `attempts < stackd_outbox_max_attempts`, `next_attempt_at <= now`, partial index on `(next_attempt_at, created_at) WHERE sent_at IS NULL`) with `FOR UPDATE SKIP LOCKED`, bumps `attempts` and pushes `next_attempt_at` by the backoff — base 10 s doubling per attempt, capped at 900 s, ±20 % jitter (`stackd_outbox_backoff_base_seconds`, `stackd_outbox_backoff_max_seconds`) — and commits; it then reads what the batch needs and commits again, so **no DB transaction is open during the HTTP calls**. A failure carrying `Retry-After` (seconds or HTTP date — Slack's 429, GitHub's secondary rate limit) or GitHub's primary-limit headers (`x-ratelimit-remaining: 0` + `x-ratelimit-reset`) defers the row until then when later than the backoff (capped at 1 h). 12 attempts by default (`stackd_outbox_max_attempts`) span over an hour; after the last one the row stays unsent (excluded from the claim), logged at error level (`notification.dead_lettered` / `vcs.dead_lettered`) and counted (`stackd_outbox_dead_letters_total{outbox}`). Deliveries are bounded: a notification target gets 30 s in all (DNS + every vetted address + response), at most 8 in flight, one run's rows in order; a VCS report gets 30 s, one repository's are posted one at a time (GitHub asks for serial requests per token), at most 4 repositories at once.

| Task | Frequency | Effect |
|---|---|---|
| `worker_lost` detection | every tick | heartbeat > 60 s (`stackd_worker_offline_seconds`) → `offline`, the silence counted only while the API could hear it: the first run in an API process, and a run more than 2 ticks after the previous one (the ticks were failing: DB or API outage), discount the stretch before them — every worker gets a full offline period to heartbeat again, and only the last such stretch is discounted, so slow ticks never postpone reaping for good; run executing on an offline worker → `failed (worker_lost)`, run left out of 2 heartbeats in a row by its live worker → `failed (job_not_running)`, both once claimed > 120 s ago (`stackd_worker_lost_seconds`; never `unconfirmed`/`confirmed`, §3.7); a job holding apply credentials (an `applying` run or a mutating command run, §4.3) only after the apply window = budget + grace (§3.7/§4.2). Each run is failed in a transaction of its own: one that cannot be (changed underneath) is logged (`scheduler.worker_lost_skipped`) and retried next tick, never holding back the others |
| Notification outbox | own loop, every tick when idle | drain `notification_outbox` (CONCEPTS §14): at-least-once, retried with backoff (see below), no DB transaction held across the HTTP POST. The row records the targets already delivered (`delivered_target_ids`): a retry re-sends to the failed targets only |
| VCS post-back outbox | own loop, every tick when idle | drain `vcs_outbox` (§18.4), same retry schedule |
| Pull requests to plan | own loop, every tick when idle | plan the PRs whose files GitHub did not give the webhook (§18.3), same retry schedule |
| Drift detection | every tick, per-env gate | enqueue the due `-refresh-only` runs (§19.2) |
| Git staleness polling | 15 min (`stackd_head_poll_interval`), own task | `git ls-remote` per (repo, branch, credentials) → update `head_sha` (§9.6); its own task, so slow git calls never delay the others |
| Cold log archiving | every tick | runs terminal for ≥ 60 s (the agent's last buffered chunks, §5.1) with `logs_archived_at IS NULL` (20 per tick) → S3 `logs/{run_id}/{phase}.log.gz` (§5.2) |
| OIDC key retirement | every tick | `retiring` keys past the longest token TTL → `retired`, out of the JWKS (§3.11) |
| Rollout approval expiry | every tick | a started rollout whose approval has expired is advanced under its lock → `paused (approval_expired)` (§21.4), without waiting for its next event |
| On-demand launches (`launch_workers`) | own loop, every 10 s (`stackd_launch_interval_seconds`) | §7.6 **Scheduler**: age the launches (timeouts → `failed`, a registered worker offline → `done`), create the launches each `on_demand` pool's demand calls for (one pool per run, none for a pool backing off after failed launches), delete one-shot workers offline for 24 h, stamp the wake-ups due — DB work only, 30 s budget; the wake-ups are then sent outside the lock, in the background |
| Retention purge | daily, own task | hot `run_logs` rows 7 d after archiving (§5.2); refresh-token families whose every token has expired (§2.5); webhook delivery ids past the 5 min anti-replay window (§13); audit events older than `audit_retention_days` (730) through the distinct `stackd_audit_purge` role (§6.1), only if `STACKD_AUDIT_PURGE_DATABASE_URL` is set |

**Single-execution guarantee**: each task takes a dedicated **PG advisory lock** (`pg_try_advisory_lock(<task_key>)`) before running; a replica that does not obtain the lock skips its tick. The lock is session-level, so it is taken and released on a **dedicated connection** held for the task's whole run, separate from the task's own DB session — the tasks commit mid-way, which returns the session's connection to the pool, and an unlock through it could land on another connection and leak the lock. No permanently elected leader (no external dependency), no double execution. The tasks are **idempotent** anyway (re-running a staleness computation or an archive breaks nothing) — the advisory lock mainly avoids redundant work and races on the `worker_lost` transitions.

**Advisory-lock keys** (one per lock, never shared — two holders of the same key would skip each other's work): 74001 `worker_lost`, 74002 notification outbox, 74003 VCS outbox, 74004 drift, 74005 head poll, 74006 OIDC key retirement, 74007 OIDC key management (the issuer's rotation lock, §3.11), 74008 rollout approval expiry, 74009 log archiving, 74010 retention purge, 74011 on-demand launches. A new lock takes the next free key and is added here.

### 7.6 On-demand workers

An `on_demand` pool (§3.7) gets **one disposable worker per job**, started in the customer's AWS account when a run needs it — ECS Fargate by default, or an AWS Lambda MicroVM. Event-driven, and **Stackd holds no AWS right**.

**Flow**

1. A claimable run matches an `on_demand` pool of its stack's space and no idle worker of that pool can take it → the scheduler creates a `worker_launches` row (`pending`) and sends a wake-up `POST {wakeup_url}/launches/{launch_id}` (header `x-api-key`; nothing secret in it).
2. API Gateway (customer account) → Step Functions `StartExecution(name = launch_id)`, a direct service integration, no Lambda; idempotent on the name.
3. The workflow → `POST /worker/v1/launches/{id}/token` (Bearer pool token, held by an EventBridge connection) → a single-use registration token.
4. The workflow → `ecs:runTask` — request-response, **not** `.sync`: the agent bounds its own lifetime, so the execution lasts seconds and stopping it can never cut an apply — with the token and the launch id as container overrides, then `POST /worker/v1/launches/{id}/status {state: launched, external_id}` (the task ARN; a 409 there means the worker already registered); on error before the task exists `{state: failed, error}`.
5. The Fargate task: the agent with `STACKD_ONE_SHOT=true` (§7.1) registers with the launch token (consumed), claims one job, runs it, deregisters (the launch is `done`), exits.
6. The job's cloud credentials come from OIDC as for any job (§10). The task has no task role.

**On Lambda MicroVMs**, steps 4–5 differ: the workflow calls `lambda:RunMicrovm` (client token = the launch id, no ingress, no idle policy — it would suspend a worker mid-job — maximum duration 8 h) and reports the MicroVM's id as `external_id`. The settings, launch token included, travel in `runHookPayload`: `{"region", "environment": {"STACKD_…": "…"}}`. The image is a memory snapshot in which `python -m agent.microvm` answers Lambda's hooks: `/ready` and `/validate` fail the image build when no tool is on PATH or a capability of the `isolated` runner is missing; `/run`, taken once, starts the one-shot agent as a new process (nothing per-launch, nor any random state, comes from the snapshot). When the agent exits, whatever its code, that supervisor calls `TerminateMicrovm`. The MicroVM's execution role — readable by the job's commands on the metadata endpoint — holds only the log group's writes and `TerminateMicrovm` on its own image.

Stackd re-emits the wake-up while a launch is `pending` and fails it after a timeout — there is no reconcile component in the customer's account.

**Reference launcher (AWS).** `deploy/terraform/aws-ondemand-workers` implements the customer side above (`compute = "fargate"`, or `"lambda_microvm"` with an image built by `deploy/terraform/aws-microvm-worker-image`): REST API Gateway with an API key and usage plan (`POST /launches/{launch_id}` → `states:StartExecution` direct integration — a finished execution's `ExecutionAlreadyExists` answered 200, already handled; `GET /probe` → a MOCK 200), a Standard state machine whose HTTP tasks authenticate through an EventBridge connection holding the pool token, and, on Fargate, an ECS cluster with a task definition (`initProcessEnabled`, no task role, on-demand Fargate only — never Spot). The worker image is `deploy/images/worker-fargate.Dockerfile` (targets `fargate` and `microvm`; the agent + one verified OpenTofu or Terraform version, `isolated` runner, one-shot by default). The registration token is visible in the execution history and the task's overrides for its short, single-use life. Guide: `docs/guide/on-demand-workers.md`.

**Launch lifecycle**: `pending` (row created, wake-up sent and re-sent) → `launched` (the launcher reported its task) → `registered` (a worker registered with the launch token) → `done` (that worker went offline: it deregistered — `POST /worker/v1/deregister` ends the launch in its transaction — or stopped heartbeating). `failed` from `pending` or `launched`, with a reason: `wakeup_unanswered` (still `pending` past the wake-up timeout), `worker_never_registered` (`launched` but no registration past the register timeout), or the error the launcher reported.

**What Stackd holds**: the launcher's URL and **wake-up key** (encrypted, write-only, §3.7) — the key only lets a caller start a launch for one of the pool's launch ids, nothing else. No AWS credential, no role to assume. The **pool token stays in the customer's account** (the EventBridge connection): the launcher, not Stackd, exchanges it for a launch's registration token. The wake-up request goes out under the notification targets' egress rules in production (https, public host, the vetted address pinned, no redirect followed). `POST /api/v1/worker-pools/{id}/wakeup-probe` (admin) checks the launcher: `GET {wakeup_url}/probe` with the key, 5 s, no redirect followed → `{ok, status, error}` (never the response body nor the key); the launcher's probe validates the key and starts nothing.

**Launcher protocol** (`/worker/v1`, additive, §7.1 — the launcher authenticates with the **pool token** of the launch's pool; a launch of another pool, or an unknown id, is a **404**):

```
POST /worker/v1/launches/{id}/token    (Bearer pool_token) → { "registration_token": "stkl_…", "expires_at" }
POST /worker/v1/launches/{id}/status   (Bearer pool_token) { "state": "launched"|"failed", "external_id"?, "error"? }
                                                           → { "id", "state" }
POST /worker/v1/register               (Bearer stkl_…) — as §7.1, joining the launch's pool
```

- **Token.** Issued while the launch is `pending` or `launched` (409 `launch_not_registrable` otherwise). Each call **rotates** it: a fresh `stkl_` + 32 random bytes (urlsafe) — the §23 token shape under its own prefix — whose SHA-256 alone is stored (`token_hash`), replacing the previous one, which stops working; it expires `stackd_launch_register_timeout_seconds` (600) after issue. Returned once, never logged nor listed.
- **Status.** `launched`: `pending → launched` (`launched_at`, `external_id`). `failed`: `pending | launched → failed` (`finished_at`, `error` — the launcher's, cut to 1,000 characters, or a default when it sends none; `external_id` kept when given); the outstanding token is cleared, and the failure audited `worker.launch_failed` in the same transaction (target the pool, actor `worker` — the launcher holds the pool token, as a registering worker does; context `launch_id`, `error`, `external_id`). Replaying the launch's current state is a **200 no-op** (the first report's values stay); any other move — a `registered`, `done` or `failed` launch reported `launched`, a `registered` or `done` one reported `failed` — is a **409** `launch_state_conflict`.
- **Registration with a launch token.** A Bearer starting with `stkl_` is a launch token: the launch must be `pending | launched` and the token unexpired, else **401** — the same answer whether it is unknown, rotated out, consumed, expired or its launch failed. The worker joins the launch's pool (effective labels, tools and the production runner gate as for any registration, §7.1/§7.4 — a refused registration does not consume the token), always as a **row of its own** (never reusing a same-name worker), with `launch_id` set; in the same transaction the token is consumed (`token_hash` NULL) and the launch moves `pending | launched → registered` (`registered_at`, `worker_id`), guarded on the token: a second registration with it — concurrent or later — gets the 401.
- **Listing.** `GET /api/v1/worker-pools/{id}/launches?limit=` (admin, as the pools; `limit` 1–200, default 50): the pool's launches newest first — `id, state, run_id, wakeups, created_at, launched_at, registered_at, finished_at, external_id, worker_id, error, last_wakeup_error`, never any token material.
- **Live updates.** Every change of a launch — its creation, each move above or the scheduler's, a wake-up's outcome recorded — sends `{"kind": "launch_event", launch_id, pool_id, state}` on the pool's WS channel (`pool:<id>`, instance admins only, §5.3), in the same transaction: the front re-reads the pool's launches and the queue on it instead of polling them fast.

The remaining moves belong to the scheduler (`app/workers/launch_scheduler.py`, through `app/workers/launches.py`).

**Scheduler** — the `launch_workers` task (§7.5): its own loop, every `stackd_launch_interval_seconds` (10), advisory lock 74011. One pass:

1. **Age the launches**, each in a transaction of its own, guarded on the state it was seen in: `pending` older than `stackd_launch_wakeup_timeout_seconds` (300, from `created_at`) → `failed` `wakeup_unanswered: <cause>` — the last wake-up's failure (`last_wakeup_error`: `HTTP 403`, `timeout`, a connection error) or `no launch reported after N wake-up(s)` when the launcher accepted them; `launched` with no registration `stackd_launch_register_timeout_seconds` (600) after `launched_at` → `failed` `worker_never_registered`; `registered` whose worker is `offline` (deregistered, or silent past `stackd_worker_offline_seconds`) or deleted → `done`. A failure is audited `worker.launch_failed`, actor `system` (§6.2).
2. **Create launches**, per `on_demand` pool **in name order**, in a transaction of its own (a pool that fails is logged and skipped). **Demand** = the runs a worker of the pool could claim now — the claim's own filters (`CLAIMABLE_WHERE`, shared with §7.2, so they cannot drift apart) evaluated with the pool's space, `labels` and `tools` for a worker holding no affinity: runs of stacks in the pool's own space, `queued` runs and `confirmed` ones past the affinity window, not in claim backoff, env unlocked, env labels ⊆ the pool's labels, the stack's tool version in `tools` (a series `1.12` matching a release of it, never a pre-release, §7.4), no other active run on the env — counted **once per environment** (the claim takes one run of an env at a time), in claim order (user runs before drift plans, oldest first) — **minus the runs that motivate an active launch of another pool** (`worker_launches.run_id`, `pending | launched | registered`): a run two overlapping pools can take is launched for once, by the first pool in name order whose demand reaches it, and the other pool's demand only takes it back once that launch has ended (a failed launch, a backing-off pool, below). **Supply** = the pool's idle online workers that are not one-shot + its `pending | launched` launches + its `registered` launches whose worker holds no non-terminal run yet (a one-shot worker that claimed its job takes no other). The pass creates `min(demand − supply, max_launches − active launches)` `pending` launches (active = `pending | launched | registered`), each with `run_id` the oldest run left unserved — informational: the worker claims whatever it can. A pool switched back to `manual` gets no new launch and no wake-up; its launches age out as above.
   **Backoff.** A pool whose launches keep failing (a wrong wake-up key, a launcher that cannot start tasks) is not woken up again at once: its **consecutive failures** n are its `failed` launches that ended (`finished_at`) after the pool's last registration (the latest `registered_at` of its launches — a worker registering is a launch's success; `pending` and `launched` ones are undecided and do not break the chain) and were created after `launch_config_changed_at` (§3.7: a change of the launch configuration resets the count). With n ≥ 1, the pool gets **no new launch before** `last finished_at + min(base × 2^(n−1), max)` — `stackd_launch_backoff_base_seconds` (60) and `stackd_launch_backoff_max_seconds` (1800): 1, 2, 4, 8, 16 then 30 min — and past it **one launch at a time** (none while one is `pending | launched`) until a launch's worker registers, which sets n back to 0. The demand is computed first: a pool with none is not backing anything off. Logged `scheduler.launch_backoff` (warning: pool, failures, until, the last error) once per failure, not at each pass.
3. **Delete one-shot workers** (`launch_id` set) `offline` with no heartbeat for `stackd_launch_worker_retention_seconds` (86400) and named by no non-terminal run. `runs.worker_id` has no foreign key (a run keeps the id) and `worker_launches.worker_id` is `ON DELETE SET NULL`: history is unchanged, only the worker row goes.
4. **Stamp the wake-ups due**: `pending` launches of `on_demand` pools never woken up, or last woken up `stackd_launch_wakeup_retry_seconds` (30) ago — `wakeups + 1`, `last_wakeup_at = now`, committed **before** sending, so no other pass, on any replica, sends them again within the retry period.

The wake-ups are sent **after the pass, outside its lock and with no DB transaction open**, in the background — the next pass never waits on a launcher: `POST {wakeup_url}/launches/{id}`, header `x-api-key` (decrypted at send time, never logged), no body, the egress rules above (5 s per request, no redirect followed), 10 s in all per wake-up, at most 4 of one pool in flight, every pool at once — a slow or hung launcher only delays its own pool's wake-ups. The outcome is recorded on the launch while it is still `pending`: `last_wakeup_error` = the failure (`HTTP <status>`, `HTTP <status> (redirect not followed)`, `timeout`, the connection error — never the response body), cleared by a 2xx; `error` stays for the terminal reason. A launch whose wake-up is in flight in this process is not stamped again until it returns.

**Queue** (§12): a waiting run that no online worker can take (one-shot workers that claimed their job excluded) but an `on_demand` pool can (its space, labels and tools, as above) is reported `launching` — a launch of such a pool is active (`launch_error`: its `last_wakeup_error`, if any), or one is due at the next pass — or `launch_failed` when none is active and **every** such pool is backing off (above; `launch_error`: the latest failed launch's `error`), instead of `no_compatible_worker`. The backoff, not a fixed window, decides it (up to 30 min between launches), so a pool that keeps failing settles on `launch_failed`, showing `launching` only while its one retry launch is under way.

**Metrics** (§20.1): `stackd_worker_launches_total{pool,outcome}` — `pool` the pool's name (admin-defined, bounded), `outcome` ∈ `launched`, `registered`, `done`, `failed_wakeup_unanswered`, `failed_worker_never_registered`, `failed_launcher` (the launcher reported it) — each counted once, after the commit of the guarded move that made it, wherever it happens (`done`: the scheduler seeing the worker offline, or the worker's deregistration; only one of them moves the launch); `stackd_worker_launch_seconds` — histogram, observed at a launch-token registration: from the motivating run becoming claimable (its confirmation when it was an apply waiting at launch time, else its creation; the launch's creation if the run is gone) to the registration.

**One-shot worker.** The launched task runs the agent in one-shot mode (§7.1: `STACKD_ONE_SHOT=true`, `STACKD_LAUNCH_TOKEN`, `STACKD_ONE_SHOT_IDLE_SECONDS`): one registration with the launch token, one job, deregistration, exit. Without a Docker daemon it runs the `isolated` runner, which a production API accepts from such a worker only (§7.4).

---

## 8. Hooks & checks (custom flows)

### 8.1 Two sources, one merge

| Source | Declaration | Modifiable by | Usage |
|---|---|---|---|
| **Platform** | UI/API, stack or environment level (table `hooks`) | writer+ (audited) | imposed governance: **not bypassable by a PR** |
| **Repo** | `.stackd.yml` file at the root of the `project_root`, versioned | anyone who pushes code | project-specific logic (file generation, terragrunt, etc.) |

Execution order at each stage: platform stack hooks → platform env hooks → repo hooks. Critical security checks go on the platform side.

### 8.2 `.stackd.yml` format

```yaml
version: 1
hooks:
  before_plan:
    - name: generate-locals
      command: ./scripts/gen-locals.sh
  after_plan:
    - name: infracost
      command: infracost breakdown --path plan.json --format table
      on_failure: warn          # fail | warn (default: fail)
    - name: no-destroy-prod
      command: jq -e '[.resource_changes[] | select(.change.actions | index("delete"))] | length == 0' plan.json
      on_failure: fail
```

### 8.3 Execution semantics

- Each hook: one shell command (`sh -c`) in the checkout (cwd = project_root), with the run's environment-kind variables (`env`, plus `sensitive_env` for **platform** hooks only). Terraform-kind variables reach tofu only, through the tfvars files (below): no hook gets them. The plan job runs the `before_init` … `after_plan` stages, the apply job (a fresh clone, §7.3) `before_apply` and `after_apply`; a command job (§4.3) runs no hook. **Decided: no opt-in.** A per-environment opt-in giving repo hooks `sensitive_env` was specified and is rejected: a repo hook is code any pusher controls, and a check that needs a secret belongs on the platform side (§8.1). A repo hook never gets it.
- **Cloud credentials (§10) not exported to repo hooks.** The `AWS_WEB_IDENTITY_TOKEN_FILE` / `AWS_ROLE_ARN` / `AWS_CONFIG_FILE` variables are injected only into the environment of **tofu** invocations and **platform** hooks (non-bypassable), never into that of **repo** hooks (same reasons as `sensitive_env`: a `.stackd.yml` pushed via PR must not be able to assume the prod apply role and exfiltrate). **Decided: no opt-in** (same reasons): a hook that needs the cloud is a platform hook. A repo hook never gets it. The token file `AWS_WEB_IDENTITY_TOKEN_FILE` names (`<workspace>/oidc_token`, outside the checkout) is on disk only while a tofu command or a platform hook runs — written fresh for each, never through a planted symlink, and removed right after — so a repo hook can't read it either (as `../oidc_token`). The same holds for the AWS config file `AWS_CONFIG_FILE` names (`<workspace>/aws_config`, §10.6), and for the filtered copy of the host's credentials file (`<workspace>/aws_credentials`, `local` runner without a default role, §10.5).
- **Repo-hook env is built from an allowlist.** Of the worker process environment, the agent's `repo_env` keeps only what any shell command needs — `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `TERM`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, the proxy settings (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, either case) and the CA bundle location (`SSL_CERT_FILE`, `SSL_CERT_DIR`) — then layers the run's non-sensitive `env`. Nothing else of the worker's own environment reaches a repo hook: a worker host can carry any secret there (the pool token, a database URL, a cloud-credential family such as `AWS_*` — exported, on the **trusted-dev** `local` runner, by a mounted `~/.aws`; the `docker` runner (prod) bakes no long-lived creds into the image), and the state backend's `TF_HTTP_*` (§11.2) go to tofu only. Anything a repo hook needs is set as a run variable. Platform hooks get the worker's environment minus the agent's own settings (the `STACKD_*` namespace, like tofu, §7.4), then the run's `env`, `sensitive_env` and cloud env. A regression test asserts a repo hook sees neither cloud nor sensitive env, nor any other worker variable.
- **Repo hooks at the `*_apply` stages: a tier flag, off by default.** A repo hook at `before_apply`/`after_apply` runs in the job holding the apply credentials, so it runs only on a tier with `repo_hooks_at_apply = true` (§2.4) — a flag, not a tier name, since tiers are a configurable, non-ordered catalog (CLAUDE.md §4, §7). **Fail closed**: the column defaults to `false` for every tier, the default catalog and existing tiers included, and a missing tier row counts as `false`; an admin turns it on per tier (`PATCH /api/v1/tiers/{id}`, audited `tier.updated` with the new values; the UI asks to type the tier's name). The claim carries the env tier's value as `repo_hooks_at_apply`; on the worker, a job without it (an older API) counts as `false`. Where it is off, only **platform** hooks execute at `before_apply`/`after_apply`; each repo hook of those stages is skipped with a visible warning — a `warn` check result with its stage (detail `skipped: …`, so `run.check_warned` audits it) and a log line in its section. The `*_init`/`*_plan` repo stages remain allowed on every tier (plan role = ReadOnly).
- `plan.json` available for reading at the `after_plan` stage — the plan job's last; the apply job is a fresh clone (§7.3) and has none. `tofu show -json` lists the run's variable values in clear, sensitive ones included: **platform** hooks read it as is; before the first **repo** hook runs it is replaced by a **masked copy** — every value tofu marks sensitive (input variables declared `sensitive`, resource attributes, outputs) and every value the agent masks in logs (§5.1) replaced by `***`, the rest kept as valid JSON. The uploaded `plan.json` artifact is that masked copy. Without that document — `show -json` failed, or printed no JSON object — the plan job fails (`plan JSON unavailable, not checked: …`) before any upload or hook: the checks never run against a stand-in empty plan. The plan job writes its plan file (`plan.tfplan`) outside the checkout and deletes it, once shown and uploaded (§7.3), before any `after_plan` hook runs: no repo hook finds the saved plan, nor raw plan JSON, in the workspace. Files the agent writes into the checkout replace whatever is there — a repo-planted symlink is never written through.
- **The run's tfvars are in the checkout only while tofu reads them.** `stackd.auto.tfvars.json` and `zzz_stackd.auto.tfvars` (§3.4) are written right before each tofu command that reads variables — `init`, `plan`, `apply` (so tofu still refuses a saved plan whose inputs changed, §7.3) and a command run's subcommand — and deleted right after it: no hook, at any stage, finds them. tofu auto-loads them as before (same precedence among the repo's own `*.auto.tfvars`, and every subcommand reads them). An environment with repo var files (§3.4) also gets them passed explicitly, as `-var-file=`, after its repo files — the same files, present for the same command only: the lifecycle is unchanged.
- **The repo token is not in the checkout.** An unpinned clone has the token in its URL (`repo_credentials`, §7.2), then the agent points `origin` back at the token-free `repo_url` before anything else runs; for a pinned commit (§7.3) `origin` is the token-free URL from the start and the one fetch is handed the authed URL itself. git keeps no other copy (`FETCH_HEAD` and the reflogs record the URL without its credentials): no hook finds the token under `.git/`.
- **The repo credential reaches the clone and `init`, nothing else.** `init` downloads the modules, and a private one hosted next to the stack's repo (`git@host:org/modules.git//net?ref=v1`, `git::https://host/org/modules.git`) needs the stack's credential: `init` — and `init` only, of the tofu commands — gets it (§7.4). A **deploy key** is a `0600` file in the workspace's secret area (outside the checkout, written fresh, never through a symlink), present while the clone runs and while each `init` runs, removed right after, and named by `GIT_SSH_COMMAND` (`-i <file> -o IdentitiesOnly=yes`: that key only, never an ssh-agent's or `~/.ssh`'s). A **token** travels as git config in `init`'s environment (`GIT_CONFIG_COUNT`/`_KEY_n`/`_VALUE_n`, `url.<authed>.insteadOf`) scoped to the repo's scheme and `host[:port]` — and, for an https repo, its `git@host:` / `ssh://git@host/` forms, rewritten to HTTPS — so it is sent to no other host, and written nowhere: git rewrites at connection time and records each module's URL as written (`.terraform/modules` holds no token). **Platform hooks too go without it**, like repo hooks: no check needs to reach the Git host with the stack's identity, and a platform hook runs check tools fed by the repo's files (above) — it is in no hook's environment and on disk during none. What `init` runs is the repo's choice (a module source can name any host): a deploy key only proves itself to an SSH server (ssh public-key auth never discloses the private key); the token is sent only to the repo's own host. Grant both read-only (§3.1).
- **Residual, on the `local` runner (trusted dev only; production refuses it, §7.4).** Hooks run as the agent's own OS user, in no container: a repo hook can reach whatever that user can — the workspace of another job running concurrently on the same worker (`STACKD_MAX_CONCURRENT_JOBS` > 1), the agent's own process environment under `/proc`, a pool-token file. A process that leaves its hook's process group (`setsid`, a new session) escapes the kill below and keeps running. The `docker` runner closes all of it (one container per command, repo hooks seeing the checkout only), and the `isolated` runner too, short of the kernel and network it shares (one fresh uid per command, §7.4); on `local`, a worker running one job at a time (`STACKD_MAX_CONCURRENT_JOBS=1`, the default) at least keeps jobs out of each other's workspaces.
- **Nothing a hook starts outlives it.** Each hook runs in its own process group; once its command exits, whatever is left in that group is killed — a background process (`cmd &`), detached from the hook's output or not. Otherwise it would run on while tofu has the tfvars and the OIDC token file on disk, or a platform hook the raw `plan.json`, and it would keep the job's environment, readable under `/proc` by any later hook running as the same user. Platform hooks alike: the check tools they run read the repo's config files (plugins, custom rules), and what lingers would carry the platform env — `sensitive_env` and the cloud env — into the repo stages. tofu too (`data "external"` runs repo code): every command the agent streams is handled the same way.
- Timeout per hook: 10 min, configurable per worker (`STACKD_HOOK_TIMEOUT_SECONDS`), for platform and repo hooks alike — cut to the job's credential deadline (§7.4). Past it the hook is killed — its whole process group, the processes it started included — and fails by its own `on_failure` (detail `timed out after <n>s`). Logs in a dedicated section of the viewer.
- **`on_failure: fail`** → run `failed`, audit `run.check_failed`. At every stage and from either source: the job fails at that stage (`job_failed`, `phase` = the stage, the failed check in `checks`) before the next tofu step — a failing `before_apply` hook means nothing is applied. A failing `after_apply` hook fails the run although the apply has already changed the infrastructure: the agent reports the outputs it read right after the apply with the failure (`job_failed(after_apply)`, `result.outputs`), so the API records them like a finished apply's (§9.1 — `env_outputs` reflects the infrastructure) and, the state matching reality again, clears the environment's drift as a finished apply does (§19, same transaction); but nothing cascades from the failed run (§9.2).
- **`on_failure: warn`** → the run continues but mandatorily goes through `unconfirmed` (even with autodeploy), warning badge + detail on the run page, audit `run.check_warned`. A human takes responsibility. At the `*_apply` stages the run is already confirmed: the apply goes on and the warning is reported in the apply job's `checks` (`phase_finished`); the API adds those checks to the plan's in `runs.check_results` and audits `run.check_warned` the same way.
- Results aggregated in `runs.check_results` and displayed in the checks status bar (the run page lists every check result — `ok`, `warn` and `fail` — with its stage). A job reports **every** check result — `ok`, `warn` and `fail`, each with the hook `stage` it ran at (`before_init` … `after_apply`; the plan tripwire's `secret_leak_suspected` has `stage: "plan"`) — on its `phase_finished`, or on its `job_failed` whatever ends it: a failing check, a tofu error, a timeout, the plan JSON, an error of the agent's own — the results of the stages that ran. The API keeps them all, plan job then apply job, in `check_results.results`; `check_results.checks` keeps the `warn`/`fail` ones, what needs attention (its meaning before `results` existed). The `run.check_warned` audit context names the warned checks and their `stages`; `run.check_failed`'s `phase` is the failing stage. A job that fails on anything but a check still has its checks recorded, and a `warn` among them audited `run.check_warned`, in the failure's transaction (the failure itself is audited `run.apply_failed`).

  ```json
  "check_results": {
    "results": [
      {"name": "fmt",       "status": "ok",   "detail": null,     "stage": "before_plan"},
      {"name": "infracost", "status": "warn", "detail": "exit 1", "stage": "after_plan",
       "source": "repo", "output": "Error: no API key\n..."},
      {"name": "smoke",     "status": "warn", "detail": "timed out after 600s", "stage": "after_apply",
       "source": "platform", "hook_id": "0197…", "hook_scope": "environment", "output": "..."}
    ],
    "checks": [
      {"name": "infracost", "status": "warn", "detail": "exit 1", "stage": "after_plan"},
      {"name": "smoke",     "status": "warn", "detail": "timed out after 600s", "stage": "after_apply"}
    ]
  }
  ```

  Each result also says **where the check came from and what it printed**, so a reader can act on a
  `warn`/`fail` without opening the logs:

  - `source` — `repo` (`.stackd.yml`) or `platform` (DB hook); for a platform hook also `hook_id`
    (the `hooks` row) and `hook_scope` (`stack` | `environment`, its `target_kind`). The claim's
    platform hooks carry `id` and `scope` for that. The tripwire's `secret_leak_suspected` and
    results from an older agent have none of them (absent = unknown, not repo).
  - `output` — for a `warn` or `fail` only: the tail of what the hook printed (stdout and stderr
    interleaved), at most the last **20 lines** and **2 KiB**, masked like the logs (§5.1: every
    sensitive value replaced before it leaves the worker) and stripped of ANSI codes; null when it
    printed nothing. The API keeps at most 2 KiB of it (the end), and drops it on an `ok` result. It
    is the same text the log section holds — no new disclosure — and goes to the same readers.

---

## 9. Dependencies, output propagation and mocks

### 9.1 Capture

At `applying → finished` (and on `job_failed(after_apply)`), from the `outputs` the job's final event carries (`tofu output -json`, §7.3) — not from the uploaded `outputs.json`:

- non-sensitive → upsert `env_outputs` + `value_hash = sha256(canonical_json)`
- sensitive → `value=NULL, sensitive=true`. Never stored nor propagated; an `output_reference` that points to it → visible config error, no silent null.
- `outputs_complete: true` (`output -json` succeeded) → the env's rows absent from `outputs` are deleted: an output removed from the code, or every one after a destroy. Downstreams then fall back to their mock, or fail with `missing_upstream_output` (§9.3).
- flag absent (an older agent, or a failed read) → upsert only, nothing is deleted.

### 9.2 Cascade — hook `on_finished(run)`

```
1. outgoing edges of run.environment
2. policy: never → skip; always → trigger;
   on_output_change → trigger if a referenced output's current value ≠ the one in
   resolved_inputs of the last applied run of the downstream env (a finished tracked/
   destroy run with confirmed_at set — never a proposed/drift plan, a command or an
   empty-diff plan, which deployed nothing; no such run → trigger)
3. run created: type=tracked, triggered_by=dependency, parent_run_id, run_group_id
4. multi-parents: downstream triggered when ALL its parents of the run group are finished
5. parent failed → branch stopped, run group = partial_failure
6. downstream env protected → stops at unconfirmed (never bypassed: the cascade confirms nothing
   on a protected env — only a human, or a rollout's approval, §2.4/§21.5)
7. a rollout's runs (rollout_id set) never cascade, the rollout being over or not; and no run is
   created on a member of an active rollout (§21.4)
```

Steps 4–5, as implemented (`cascade()`, called when a tracked run ends `finished`: after any
tracked apply — a run without a group roots its own, the runs it triggers carry its id as
`run_group_id` — and after an **empty plan** of a run that carries a group, since it may be the
parent a downstream waits for):

- *The whole group is decided at once*, under a lock on the group's root run (two parents finishing
  at the same moment are serialized: the second sees the first's outcome). Every environment
  reachable from the root's env — the group's *scope*, loaded edge level by edge level from the
  root's env — is settled in topological order. With a run in the group it is `done` (finished;
  *applied* if confirmed), `broken` (failed, discarded, canceled) or `active`. Without one, from its
  upstreams in the scope, in this order: one `broken` → `broken`; else one `active` or `waiting` →
  `waiting`; else (all settled) it is *decided*: a run is created if an edge from an *applied*
  upstream passes its policy (step 2), else it is `skipped` (settled, no run).
- *A decision is taken once.* An environment is decided by the cascade of the run that settles its
  last upstream — the only cascade from which it is reachable once all its upstreams are settled.
  A later cascade of the group (from a run that is not upstream of it) keeps it as it is: a
  `skipped` environment is never revisited, even if an upstream's live outputs change meanwhile
  (e.g. an apply of that upstream outside the group), so it never gets a late run in the group.
  `on_output_change` is therefore read once, against the outputs current at that decision.
- *Multi-parent gating.* So a downstream waits for every upstream in the scope that may still run —
  a direct parent, or one only reached through another environment of the group, also one still
  `waiting` itself — whatever the order the edges are read in, and is triggered once, by the last of
  them. An upstream outside the scope does not hold it back (its current outputs are used). A
  downstream gets at most one run per group.
- *Parent.* A triggered run's `parent_run_id` is the run of an *applied* upstream whose edge passed
  its policy — of those, the one that finished last (ties: the greater run id). It is not
  necessarily the run that released the downstream (e.g. an empty plan, or a parent whose `never`
  edge did not pass); that one is recorded in the `run.triggered` audit context as
  `released_by_run_id`, next to `parent_run_id`.
- *Stop on failure.* A run of the group ending `failed`, `discarded` or `canceled` triggers nothing
  downstream, and every environment reachable from it — also through environments that never got a
  run — gets no run in that group.
- *Group status*, computed (not stored) and exposed on `GET /api/v1/runs/{id}` as `run_group`
  (`{id, status}`, for the group the run belongs to or roots; runs also carry `run_group_id` and
  `parent_run_id`): `running` while a run of the group is queued or active, else `partial_failure`
  if one failed, was discarded or canceled, else `succeeded`. A group can cross spaces (its edges
  can): the status counts only the runs of the spaces the caller may read (§2.4) — every run for an
  instance admin.
- *Confirmation.* A cascade run is routed like any other plan (§4.2): it auto-confirms only on an
  `autodeploy`, unprotected environment, with no mock and no `warn` check.
- *Environment rollouts* (§21). A run that belongs to a rollout never calls the cascade — even one
  finishing after its rollout was canceled: the rollout drives its members, and a member's
  downstreams outside the rollout are not triggered (they show as stale, §9.6; include them in the
  rollout, or trigger them). A downstream that is a member of an **active** rollout (any non-terminal
  state, `awaiting_approval` included) gets no cascade run either: it is settled `skipped` in the
  group, and the rollout plans it in its turn, reading the then-current outputs at claim. If that
  member had already planned (status other than `pending`), the rollout's creator and approver get
  a `rollout_upstream_changed` notification (§17.1) instead of a run planned behind the rollout's
  back, naming the run that would have been its parent (the rule above). Like any decision of the
  group, this one is taken once. Rollout runs carry no `run_group_id`: the rollout is their group.

Resolution of inputs at claim time (fresh values), snapshot frozen in `resolved_inputs`.

### 9.3 Mock outputs (bootstrap, inspired by Terragrunt)

**Problem**: how to plan `app/dev` if `network/dev` has never been applied? Without a mechanism, the cascade has a chicken-and-egg problem at creation time.

**Mechanism**:

1. Each `output_reference` can define a `mock_value` (JSON: string, number, list, map).
2. When resolving inputs at claim time, for each reference:
   - the upstream output **exists** in `env_outputs` → real value (the mock is ignored, even on a PR)
   - the output **does not exist** AND `mock_value` is defined → mock injected, the reference is listed in `mock_inputs` of the payload
   - the output does not exist AND no mock → run `failed` immediately with an explicit error (`missing_upstream_output`)
   - "does not exist" covers an upstream never applied, an output removed from its code and a destroyed upstream: its last apply deleted the rows (§9.1)
3. The run is marked `used_mocks=true` + audit `dependency.mock_consumed` (which references).
4. **Guardrails**:
   - highly visible "MOCKED" badge on the run page + list of mocked values
   - `unconfirmed → confirmed` **refused** if `used_mocks` and `environment.allow_mock_apply=false` (default): a mocked plan serves to validate the config, not to be applied (409)
   - re-checked at the apply claim against the apply-time resolution: an input that falls back to a mock between confirm and apply fails the run (`dependency_mock:mock_apply_disabled`) on such an env
   - never autodeploy a mocked run
   - proposed runs (PR) use mocks freely (plan-only by nature)

**Good mock values**: plausible for the type expected by the provider (`vpc-mock00000000`, `subnet-mock...`) — documented, with examples per common AWS resource type.

### 9.4 Run groups

`POST /environments/{id}/runs` with `{"with_downstream": true}` in the body: the run roots its own group (`run_group_id` = its id), so even an empty plan of it cascades (§9.2); subsequent levels via cascade, which computes the subgraph (BFS from the root's env, level by level) and its topological order (Kahn). UI: graph colored by state (see DESIGN.md §5.4).

### 9.5 Multi-region patterns (reference recipes)

The model has no native "region" dimension: the region is configuration, the environment is the unit. Two recipes cover the real cases:

**A. Identical deployment in N regions**

```
stack core-network (single code, main branch)
├── env prod-eu-west-1   ← variable sets: [tier-prod, region-eu-west-1]
├── env prod-us-east-1   ← variable sets: [tier-prod, region-us-east-1]
└── env dev-eu-west-1    ← variable sets: [tier-dev,  region-eu-west-1]
```

- Everything that differs between regions lives in the `region-*` sets (provider region, AZs, CIDRs, AMIs). Everything that differs between tiers lives in the `tier-*` sets.
- A push on the tracked branch triggers one run per env (multi-region iso-prod).
- Since the `cloud_integration` is per env, each region can assume a different IAM role (or even a different AWS account).

**B. Primary region A → secondary "similar but not identical" in region B, with outputs from A**

Choice of form, in order of preference:

1. **Same stack, difference via variables**: a `TF_VAR_is_primary` flag (+ `count`/`for_each` in the code) if the difference is conditional. Maximizes reuse.
2. **Separate stack** (other `project_root` of the same repo or another repo) if the difference is structural. Avoids invasive conditionals.

Output flow: an ordinary `env_dependencies` edge —

```
network/prod-eu-primary ──▶ network/prod-us-secondary
  output_references:
    global_cluster_arn → TF_VAR_global_cluster_arn   (mock: "arn:aws:rds::mock")
    kms_replica_key_id → TF_VAR_kms_key_id           (mock: "mrk-mock0000")
  trigger_policy: on_output_change
```

- **A dependency between two environments of the same stack is valid**: the constraint only forbids self-reference (`upstream <> downstream`). The intra-stack primary/secondary pattern is therefore native.
- Bootstrap: mocks allow planning region B before the first apply of A (§9.3); the apply of B remains blocked as long as it consumes mocks.
- Env B `protected` → the cascade stops at `unconfirmed`: promoting a change from primary to the secondary region goes through a human.
- The `link-by-name` helper does not apply (different env names): the edges are created explicitly — a cross-region relationship must be a choice, not an automatism.

**C. Standing up a new region or a new environment across all stacks** (§21)

1. A variable set with a label **selector** (`region: eu-west-3`) carries everything the region
   changes (§3.4). ⚠ An environment's labels also **route its runs** (§7.2: a worker takes a run
   only if it carries all of the env's labels): a `region` label on the env needs a worker pool
   labelled `region: eu-west-3` too — often what a region wants anyway (workers in the region). If
   not, put the region set on the env by explicit attachment instead of a label selector.
2. `POST /spaces/{id}/environment-clones {reference_name: "prod", name: "prod-euw3", overrides:
   {labels: {region: "eu-west-3"}}}` creates `prod-euw3` in every stack that has a `prod`, with its
   governance and its dependency edges — the selector attaches the region set by itself, and a
   model's env variable or explicit attachment that would shadow one of its keys is left out
   (`not_copied`, §21.2). Fill in the reported `missing_secrets` (and the cloud integrations, if not
   copied); until then the new envs have `autodeploy` off.
3. `POST /rollouts {env_name: "prod-euw3"}`, approved once by an approver: the graph is planned and
   applied level by level, every creates-only plan confirmed under the approval; anything else stops
   for a human (§21.5).

### 9.6 Git staleness — "applied ≠ branch head"

> To be distinguished from **infrastructure drift** (state vs cloud reality, Phase 7): here we compare the **last applied commit** to the **HEAD of the tracked branch**. Typical case: apply Monday 9:00 on `abc1234`, PR merged at 9:15 → the environment is one commit behind.

**Computation**:

```
last_applied_sha = commit_sha of the last finished run (type tracked, with apply or no-change;
                   never a targeted apply, §3.5)
env.head_sha     = known head of env.branch
stale            = head_sha present AND last_applied_sha present AND head_sha ≠ last_applied_sha
```

No applied run yet (or a last run with no pinned commit) → `stale = false`: the applied commit is unknown. Computed for every env the API returns, in one query per request.

**Updating `head_sha`** (from most precise to fallback):

1. **Push webhook** (Phase 5): immediate update of all envs tracking the branch — even if the webhook does not trigger a run (filtered on the paths that concern the stack, §3.1: a push whose commits list no file at all is conservatively treated as concerning it), it always updates `head_sha` — on the envs still tracking that branch when it is written (guarded update: an env re-pointed meanwhile gets neither the head nor a run). A push that **deletes** the branch (`deleted: true`, all-zero `after`) triggers no run and never records the zero SHA: it clears `head_sha`, `commits_ahead` and `affects_project_root` (so the env is not `stale`), stamping `head_updated_at` with the receipt time.
2. **Fallback polling**: `git ls-remote` per (repo, branch) every 15 min (`stackd_head_poll_interval`; periodic task, deduplicated by repo across the stacks sharing it — and by their repo credentials, so no stack's head is read with another stack's token) — covers absent or lost webhooks. Only envs whose head was not observed within the interval (by a webhook, a manual refresh or a previous poll, on any replica) are polled; a head recorded by a webhook while the poll runs is never overwritten. No DB transaction is held across the git calls, which run concurrently (at most 8 at a time); a failing repo is logged (never its token) and retried at the next poll, without blocking the others. The poll runs as a task of its own (still under its advisory lock, §7.5), so git calls outlasting a scheduler tick never delay the other periodic tasks; a poll still running when the next one is due skips that one.
3. **Manual**: `POST /api/v1/environments/{id}/refresh-head`. Like the poll, it holds no DB transaction across its git call, and does not record the head if the env was re-pointed to another branch meanwhile. The recorded refresh is audited `environment.head_refreshed` (branch, old and new SHA) in the same transaction.

Changing an environment's `branch` (`PATCH`) clears `head_sha`, `head_updated_at`, `commits_ahead` and `affects_project_root`: the recorded head was the old branch's, and the env is then due at the next poll.

**Two levels of precision**:

- *Level 1 — branch ahead*: SHA comparison, always available. `commits_ahead` via the Git provider's compare API if available, otherwise binary "behind" display.
- *Level 2 — concerns you*: `affects_project_root` = at least one commit ahead touches the stack — a file under `project_root` or matching its `trigger_paths` (§3.1, the same `touches_stack` predicate as the webhook) — from the GitHub/GitLab compare API's file list, a renamed file counting by both its new and its previous path (`previous_filename`). The field keeps its name for API compatibility; it means "touches the stack", not only its root folder. If unavailable: NULL, the UI stays at level 1. **Status: not computed yet** — no compare call is made today, so the field is NULL except where §9.6 clears it.

**Effects**:

- `↑N` chip on the env cell (DESIGN.md §5.1) and the env header; attenuated variant if `affects_project_root = false` ("the branch moved ahead, but not in this stack's paths"). Shipped: the chip (`ModifierChips`, overview matrix and env header) and the banner below (run page).
- **Obsolete `unconfirmed` run**: if `head_sha` advances while a plan awaits confirmation, banner on the run page — "plan computed on `abc1234`, the branch advanced by N commits" — with a *Re-plan* action (discard + new run on the head). Confirmation remains **possible** (applying a specific commit is legitimate) but the obsolescence is impossible to miss.
- No automatic action: staleness is information, never a trigger (that is the role of webhooks).
- On an unmanaged-state env, "last applied" is what *Stackd* applied: a change made outside it (a
  hand-run apply) is not seen here, but by the state observation of §19.7, which flags the env.
- `GET /api/v1/environments/{id}` exposes `head_sha`, `commits_ahead`, `affects_project_root`, `stale`, and
  `last_applied_sha` (the commit of the last finished, untargeted tracked run — what `stale` compares
  `head_sha` with; `null` before any apply).

### 9.7 Environment promotion (trunk-based)

`POST /api/v1/environments/{target_id}/promote` `{from_environment_id}` re-deploys the **exact commit
currently applied** on a sibling environment (same stack) to the target: it takes the `commit_sha` of
the source's last **applied** run — a confirmed `tracked` run that finished, never a PR or drift plan
(`proposed`), a command run, an empty plan or a **targeted** apply (`plan_options.targets`, §3.5: it
applied only part of its commit, so it is skipped and the last full apply is the source; a
replace-only apply counts) — and creates a **tracked** run on the target pinned to
that commit (409 if that last apply was a `destroy`: nothing is applied any more). This
is the trunk-based promotion primitive (dev → staging → prod of the *same* stack, as opposed to the
cross-stack §9.2 cascade). Triggering needs `writer`; the apply is gated as usual at confirm
(`can_apply` + 4-eyes). 400 on a cross-stack pair, 409 if the source has no applied commit yet.
Audited as `run.promoted` (context: from env/run, target env, commit).

---

## 10. Dynamic cloud credentials — OIDC workload identity

### 10.1 The platform as OIDC issuer

```
GET /.well-known/openid-configuration     → issuer, jwks_uri, alg RS256
GET /oidc/jwks                            → public keys (kid, rotation)
```

- RS256 key pair, stored encrypted (or KMS), rotation with overlap (the old key stays in the JWKS for the lifetime of in-flight tokens).
- The issuer must be reachable over HTTPS by AWS STS (public URL; the Identity Provider is created on the AWS side — see §10.3).

### 10.2 Workload token (signed at claim, per phase)

```json
{
  "iss": "https://stackd.example.com",
  "sub": "run:prod:core-network:apply",       // tier:stack:phase — basis of the trust policies
  "aud": "sts.amazonaws.com",
  "environment": "prod", "tier": "prod", "stack": "core-network",
  "environment_id": "...", "run_id": "...", "phase": "apply",
  "triggered_by": "dependency",
  "iat": <now>,
  "exp": <now + min(session_duration, max duration of the phase)>
}
```

`iss` is `STACKD_PUBLIC_URL`; the token is RS256, its header carries the signing key's `kid`. `session_duration` is the integration's (default 3600 s, 900 to 43200 s — AssumeRoleWithWebIdentity's own bounds, 422 otherwise); with the space's profiles only (§10.6), the phase cap alone applies. For the `plan` phase the phase cap is 30 min. For the `apply` phase — an apply, or a mutating command run (§4.3) — the phase cap is the apply window (`apply_reclaim_window_seconds`, §3.7), so the cloud credentials never outlive the job's worker-lost reclaim cutoff.

> The tier segment in the `sub` (`run:<tier>:...`) is what materializes the **double lock** of §2.4: Stackd refuses the confirmation on the API side *and* the AWS trust policy refuses the AssumeRole if the tier does not match. A prod write role is only assumable by a prod-tier token.

### 10.3 AWS side (example — the Terraform module is not shipped in the repo yet)

```hcl
# Trust policy of the prod apply role — refuses everything else
condition {
  test     = "StringLike"
  variable = "stackd.example.com:sub"
  values   = ["run:prod:*:apply"]
}
```

Recommended pattern: `plan_role_arn` = ReadOnly role (+ S3 module access), `apply_role_arn` = scoped write role. A PR plan **physically** cannot modify the infra.

**Named profiles (§10.6)** are roles like the default ones: each profile's plan and apply role, in
whatever account it lives, needs the IAM OIDC identity provider for Stackd's issuer in **that**
account and a trust policy with the **same** `aud`/`sub` conditions as the default roles (tier and
phase pinned: a profile's apply role trusts `run:prod:*:apply` only). A profile is no way around
the double lock: its apply role is only reachable with an apply-phase token. One exception to
"plan = read-only": a plan role that reads a state held on an S3 backend with `use_lockfile = true`
(unmanaged state, §11.3) also needs `s3:PutObject` and `s3:DeleteObject` on the `<key>.tflock`
objects — a plan takes the state lock — and nothing writable on the state object itself.

**The state backend identity (§10.6)** is such a profile, so the same rules hold. Its roles live
in the account that holds the state bucket, which therefore needs its **own** IAM OIDC identity
provider for Stackd's issuer, and their trust policies carry the same `aud`/`sub` conditions with
the tier and the phase pinned. The **plan** state role reads the state — `s3:GetObject` on the
state key, `s3:ListBucket` on the bucket — and takes the lock: `s3:PutObject` / `s3:DeleteObject`
on `<key>.tflock` (`use_lockfile = true`), or `dynamodb:GetItem` / `PutItem` / `DeleteItem` on the
lock table (`dynamodb:DescribeTable` / `GetItem` / `PutItem` / `DeleteItem`, the legacy
`dynamodb_table`); nothing writable on the state object. The **apply** state role (an apply, a
mutating command) also writes the state: `s3:PutObject` on the state key. With SSE-KMS on the
bucket, both need `kms:Decrypt` and `kms:GenerateDataKey` on its key — a plan writes the
`.tflock` object, an encrypted write too — and the apply role `kms:Encrypt` as well.

**The wildcard only covers the `stack` segment** (`run:prod:*:apply` = "any stack, but prod tier AND apply phase"). `tier` and `phase` are always fixed in the condition: they are what materializes the double lock (§2.4). A role whose trust policy left the tier or the phase as a wildcard (`run:*:*:*`) would cancel the guard — to be banned (see §13).

A role shared by environments of several tiers needs the union of their `sub` values
(`run:dev:*:plan`, `run:staging:*:plan`). Acceptable for a read-only plan role; an **apply** role
shared across tiers weakens the tier lock (a lower tier's apply token assumes it) — one apply role
per tier.

**Generated documents** — `GET /api/v1/environments/{id}/cloud-integration/aws-setup` (same read
permission as `GET …/cloud-integration`; 404 without an integration) generates, from the saved
integration, what the AWS side needs. Server-side, because the issuer and the `sub` format are the
API's:

```json
{
  "issuer": "https://stackd.example.com",            // STACKD_PUBLIC_URL
  "audience": "sts.amazonaws.com",
  "tier": "prod",
  "subjects": {"plan": "run:prod:*:plan", "apply": "run:prod:*:apply"},
  "providers": [{"partition": "aws", "account_id": "111111111111",
                 "arn": "arn:aws:iam::111111111111:oidc-provider/stackd.example.com"}],
  "roles": [{"role_arn": "...", "partition": "aws", "account_id": "111111111111",
             "phases": ["plan"], "state_backend": false,
             "used_by": [{"target": "default" | "<profile>", "phase": "plan", "state_backend": false}],
             "trust_policy": { ... }}],
  "state_backend": null | {"profile": "tfstates", "placeholders": ["<STATE_BUCKET>", "<KEY_PREFIX>",
             "<KMS_KEY_ARN>", "<LOCK_TABLE_ARN>"],
             "roles": [{"phase": "plan" | "apply", "role_arn": "...", "policy": { ... },
                        "optional": [{"id": "dynamodb_lock_table" | "sse_kms", "title": "...",
                                      "statement": { ... }}]}]},
  "warnings": [{"code": "...", "detail": "...", "role_arn"?: "..."}],
  "notes": ["..."]
}
```

- **Providers**: one IAM OIDC identity provider per (partition, account) parsed from every role
  ARN — the default roles and each profile's — named
  `arn:<partition>:iam::<account>:oidc-provider/<issuer host + path>`. The partition comes from the
  ARN (`aws`, `aws-us-gov`, `aws-cn`).
- **Trust policies**: one per distinct role ARN: `Federated` = the provider of the role's account,
  `sts:AssumeRoleWithWebIdentity`, `StringEquals <issuer host+path>:aud = sts.amazonaws.com`,
  `StringLike <issuer host+path>:sub = run:<env tier>:*:<phase>` — the env's tier and the role's
  phase pinned, never a wildcard. A role used as both a plan and an apply role (by one target or
  two) lists both values and raises a warning.
- **State role templates** (only with a `state_profile`): permission policies for its plan and
  apply roles, with placeholders — the bucket and key are in the repo's backend configuration,
  which the API does not read. Plan: `s3:ListBucket` on the bucket conditioned on
  `s3:prefix = <KEY_PREFIX>*`, `s3:GetObject` on `<KEY_PREFIX>*`, `s3:PutObject` /
  `s3:DeleteObject` on `<KEY_PREFIX>*.tflock`. Apply: the same `s3:ListBucket`, `s3:GetObject` /
  `s3:PutObject` on `<KEY_PREFIX>*` (state and lock objects), `s3:DeleteObject` on
  `<KEY_PREFIX>*.tflock`. Two optional statements each: the legacy DynamoDB lock table on
  `<LOCK_TABLE_ARN>`, and SSE-KMS on `<KMS_KEY_ARN>` (the actions above).
- **Warnings**: `role_shared_by_plan_and_apply` (plan tokens could assume a write role),
  `issuer_not_https` (AWS only trusts an HTTPS issuer), `state_profile_unused` (managed state:
  `init` does not use it), `invalid_role_arn` (a default role stored before default roles were
  validated that is not an IAM role ARN — no trust policy for it). **Notes**: the multi-tier rule above, and that apply roles cannot be tested.

**Test** — `POST /api/v1/environments/{id}/cloud-integration/test` (admin) signs one plan-phase
workload token for the env (§10.2) and tries `AssumeRoleWithWebIdentity` with it on **every plan
role**: the default one, then each named profile's (§10.6) in name order, the state profile
included and flagged — each through the STS endpoint of its region (the profile's, else the
integration's, else its partition's default), at most 8 at a time, with the API's AWS client
timeouts. Always **200** when the integration exists, whatever the outcomes — `{ok, results:
[{target: "default" | <profile>, state_backend, inherited, role_arn, region, ok, assumed_role | error}]}`,
`ok` = every target of the env's own assumed — a profile inherited from the space may be refused
because its role trusts other tiers, which only its own result says —, `error` the STS error text verbatim; one refusal never stops the
others. **Apply roles are never tested**: that would take signing an apply-phase token outside an
apply job, which is exactly what the double lock forbids (§2.4, §10.2) — a real apply is their
first test.

### 10.4 Worker side

The worker exchanges nothing itself in the simple case: it writes the token to a file and exports `AWS_WEB_IDENTITY_TOKEN_FILE` + `AWS_ROLE_ARN` + `AWS_ROLE_SESSION_NAME=stackd-{run_id}` (+ `AWS_REGION` when the integration sets one) to tofu and platform hooks only — never repo hooks — and the file exists only while one of them runs (§8.3) — the AWS SDK in the providers does the AssumeRoleWithWebIdentity natively. The session name = run_id → **CloudTrail traces every AWS action back to the run** (and therefore back to the human who confirmed: complete audit loop).

Alongside the token, the worker writes a platform-generated AWS config file (`aws_config`, same
place, same lifecycle) and exports `AWS_CONFIG_FILE` to it, plus `AWS_SHARED_CREDENTIALS_FILE=/dev/null`
(no credentials file of the worker host — the trusted-dev `local` runner's `~/.aws` — may define a
profile's credentials ahead of its role; without a default role, see §10.5); the file holds a `[default]` section mirroring the
default role and one section per named profile (§10.6).

Fallback: neither a `cloud_integration` nor a profile in the space → classic static variables (variable set `aws-credentials`). With named profiles but **no default role** (§10.6), none of the variables of the first paragraph is exported and the config file has no `[default]` section: code naming a profile assumes its role, code naming none keeps those static variables.

### 10.5 Priority and coexistence

If the job has a **default role** AND static AWS credentials are resolved → the OIDC credentials win, config warning displayed (a classic source of confusion). "Win" has to be literal: the AWS SDK's credential chain reads static keys **before** the web identity token, so layering the OIDC variables on top is not enough. Hence:

- **At claim (API)**: every environment-kind variable the SDK reads as a credential — `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_SECURITY_TOKEN`, `AWS_PROFILE`, `AWS_DEFAULT_PROFILE`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE`, `AWS_CONTAINER_CREDENTIALS_{FULL,RELATIVE}_URI`, `AWS_CONTAINER_AUTHORIZATION_TOKEN` — is dropped before the payload is built: not in `env`/`sensitive_env`, not fetched when it is an external reference (§15), not in `mask_values`. The run's `variable_provenance` records it as `shadowed:<layer>` (e.g. `shadowed:set:aws-credentials`). Settings that are not credentials (`AWS_REGION`, …) stay.
- **On the worker**: the same names are dropped from the worker host's own environment (the trusted-dev `local` runner's mounted `~/.aws`) — and, defence in depth, from the job's `env`/`sensitive_env` — for tofu and platform hooks of a job carrying OIDC credentials; then the platform's own `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` (§10.4, §10.6) are set, last.
- **Warning**: `GET`/`PUT /environments/{id}/cloud-integration` return `warnings: [{code: "static_aws_credentials_shadowed", variables: [names], detail}]` — names only, never values — shown on the env's cloud panel.

Without OIDC credentials, static credentials are the env's fallback (§10.4) and pass unchanged.

**Named profiles without a default role** (§10.6): the static credentials are still the identity of the code that names no profile, so they pass — a named profile wins over them where the code names it (checked with OpenTofu 1.12 and Terraform 1.14). Only `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` are dropped, at claim and on the worker: the job's own config file defines the profiles. A run variable `AWS_PROFILE` / `AWS_DEFAULT_PROFILE` stays (it may name one of them). The worker host's own AWS files depend on the runner:

- `local` (trusted dev): the commands already read them as the agent's user, so declaring a profile on a space must not take them away. The agent copies the host's config file into the job's, and its credentials file next to it (`aws_credentials`, 0600, `AWS_SHARED_CREDENTIALS_FILE`), **without the sections whose name the job defines** — keys the host holds under such a name would win over its role. Same lifecycle as the token file: on disk only while tofu or a platform hook runs. The host's `AWS_PROFILE` stays.
- `isolated`, `docker`: the commands never read the host's files; its `AWS_PROFILE` is dropped, since it names a profile of a file the job does not read.

### 10.6 Named AWS profiles

Terraform written for humans on SSO names its identities: `provider "aws" { profile = "prod-admin" }`,
a backend config file with `profile = "tfstates"`, a `terraform_remote_state` with a `profile` —
sometimes in other AWS accounts. Under the single OIDC identity of §10.4 such code fails (`failed
to get shared config profile`). A cloud integration can therefore map **profile names to roles**,
so that code runs unchanged — and the same code keeps working by hand, on the operator's own
`~/.aws/config` with the same profile names.

- **Model** (`cloud_integrations.profiles`, §3.10): `{name: {plan_role_arn, apply_role_arn,
  region|null}}`, next to the default plan/apply roles (the job's identity when the code names no
  profile). The default roles go together, and are optional next to at least one named profile.
- **Per space** (`spaces.aws_profiles`, §3.0): the same map, declared once and inherited by
  **every** environment of the space, with or without a `cloud_integration`. Nothing says which
  profiles an environment uses: its code names them, and an unused one is never assumed.
  - `GET /spaces/{id}/aws-profiles` (any member of the space) returns `{profiles}`; `PUT` replaces
    the whole set. Its optional `expected` is the set the edit started from: `409` when it is no
    longer the stored one, so a save never undoes another. Both this and an import (§22) re-read the
    set under a lock on the space's row. **Instance admin only**, a space admin included in the refusal: the workload
    token names no space (§10.2), so a role that trusts Stackd trusts it for every space, and
    declaring one is an instance decision, as for a cloud integration. Audited
    `space.aws_profiles_updated` with the names added, removed and changed.
  - **Merge** (`app/oidc/identity.py`, the one place that computes a run's identity): the space's
    profiles, then the integration's, which win **by name** and whole (never a role from each).
    Default roles, default region, session duration and `state_profile` come from the integration
    alone. Without an integration there is no default role.
  - `state_profile` names one of the integration's **own** profiles. To give `init` a profile of
    the space, name it where the backend is configured: in the repo's backend file, or as
    `profile` in the env's inline `backend_config` (§11.3).
  - **What gates a profile is AWS**: any stack of the space may name any of its profiles, and gets
    the role only if that role's trust policy accepts the run's tier and phase (§10.3). A role
    that only some environments may use belongs to their `cloud_integration`.
  - Consequence at claim: every run of a space with profiles carries a workload token (§10.2).
    Without an integration nothing sets its duration, so it lasts the phase cap: 30 min for a plan
    — which may itself run longer (§7.4), but can't assume a role past that — and the whole apply
    window for an apply.
- **Validation** (`PUT …/cloud-integration`, `PUT …/aws-profiles`, the configuration document §22 — one Pydantic model,
  422 otherwise): at most **50** profiles; a name matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`
  (it becomes an INI section header: no space, bracket or newline) and is not `default` (reserved,
  below); each role is an IAM role ARN, `^arn:aws[a-z-]*:iam::\d{12}:role/[A-Za-z0-9+=,.@_/-]+$`;
  a region matches `^[a-z]{2}(-[a-z]+)+-\d+$`.
  The integration's **default** plan/apply roles follow the same role ARN rule and its region the
  same region rule — they are mirrored into the `[default]` section. A row stored before these
  checks still exports as is (§22.2); importing it is refused with the reason.
- **Claim** (§7.2): `cloud_credentials.profiles` gives each profile the role of the job's credential
  phase, the space's included — the plan role for a plan-phase job, the apply role for an apply-phase one: the same
  rule, from the same `cred_phase`, as the default role (§10.2). There is one workload token per
  job; every profile assumes its role with it, so the `sub` (tier, phase) gates each profile's
  role exactly as it gates the default one.
- **Worker** — the config file of §10.4, generated from the payload:

    ```ini
    [default]
    role_arn = <role_arn of the job>
    web_identity_token_file = <the job's OIDC token file>
    role_session_name = stackd-<run_id>
    region = <integration region, when set>

    [profile tfstates]
    role_arn = <the profile's role for the job's credential phase>
    web_identity_token_file = <the job's OIDC token file>
    role_session_name = stackd-<run_id>
    region = <the profile's region, when set>
    ```

    Without a default role on the `local` runner, the host's own sections come first (§10.5).

    `AWS_CONFIG_FILE` points at it for tofu and platform hooks only — never repo hooks (§8.3) —
    and, like the token file, it is on disk only while one of them runs. It is written whenever the
    job holds OIDC credentials, with or without named profiles. A value the worker would write
    that could break out of its line or section (a newline, a bracket in a name) fails the job.

- **`[default]`** mirrors the default role so that code naming `profile = "default"` works too,
  and tools that read the config file rather than the environment get the same identity. Hence
  `default` is not a valid profile name: the default identity is the integration's default role,
  set in one place.
  Without a default role the section is left out.
- **`AWS_PROFILE` is never set** by the platform, and with a default role a user-supplied
  `AWS_PROFILE`, `AWS_DEFAULT_PROFILE` or `AWS_CONFIG_FILE` is still dropped (§10.5) — at claim, and
  by the worker from both its host environment and the job's. A job uses a named profile only where its code
  names one; elsewhere it runs as the default role (the SDKs read `AWS_ROLE_ARN` +
  `AWS_WEB_IDENTITY_TOKEN_FILE` before the `[default]` section, and both name the same role).
- **Region precedence** is the SDKs': an explicit `region` in the code first, then `AWS_REGION`
  (the integration's region, else a run variable), then the profile's `region`. A profile's region
  only matters where neither of the first two is set.
- **State backend identity** (`cloud_integrations.state_profile`, §3.10). With an unmanaged
  backend (`managed_state = false`, §11.3) the state bucket often lives in a shared account and
  needs an identity of its own, distinct from the default roles. `state_profile` designates one
  of `profiles` as that identity:
  - **Validation** (the same model, route and document §22 — 422 otherwise): it is a key of
    `profiles`. It cannot coexist with a `profile` key in the env's inline `backend_config`: a
    `PUT …/cloud-integration` setting `state_profile` on an env whose `backend_config` has a
    `profile` is a **422**, and so is a `PATCH /environments/{id}` writing a `backend_config` with
    a `profile` while the integration has a `state_profile` (and an import ending in that state).
    Two Stackd settings naming the backend's profile would leave one silently ignored. A
    `profile` in the repo's backend block or `backend_config_file` cannot be checked (it is code)
    and is overridden, below.
  - **Claim** (§7.2): `cloud_credentials.state_profile` is the name when the env is
    `managed_state = false`, else `null` — managed state goes through Stackd's HTTP backend with
    a state token (§11.2) and needs no AWS identity. The profile's role follows the job's
    credential phase like every profile: a plan-phase job reads the state and takes the lock with
    the profile's plan role, an apply-phase job (apply, mutating command) writes it with its apply
    role (§10.3 lists the permissions).
  - **Worker**: `init` appends `-backend-config=profile=<state_profile>` **last**, after the
    env's `backend_config_file` and `backend_config` (§11.3): the last `-backend-config` for a key
    wins, so it overrides a `profile` in the repo's backend file or block. An `assume_role` in the
    backend configuration still applies, chained from the profile's role.
  - **Remote state**: being a named profile, it is also in the generated config file, so a
    `terraform_remote_state` block naming that profile reads with it. A `terraform_remote_state`
    block naming **no** profile runs as the default role, which then needs read access to that
    state itself.
  - Copied by an environment clone (§21.2) and carried by the configuration document (§22) with
    the integration; `cloud_integration.created/updated` audit `state_profile` in their context.
- **AWS side** (§10.3): `GET …/cloud-integration/aws-setup` generates each profile's trust
  policies (one OIDC provider per account involved), and for the state profile its permission
  policy templates; `POST …/cloud-integration/test` tries each profile's **plan** role with the
  default one — the state profile's flagged, the space's flagged `inherited` — and never an apply
  role. For a profile of the space whose role does not trust this env's tier, a refusal is the
  expected answer.
- **AWS side of a space** — `GET /spaces/{id}/aws-profiles/aws-setup?tier=prod&tier=staging` (any
  member) generates the same providers and trust policies for the space's profiles, for the tiers
  asked for: at least one, each in the catalog (422 otherwise), since nothing says which tiers a
  profile serves. `tiers` and lists in `subjects` replace `tier`; several tiers raise the warning
  `apply_role_shared_across_tiers`. The env's `aws-setup` lists its own roles only — an inherited
  role there would suggest trusting, say, a prod role from a dev tier.
- **Out of scope**: `source_profile` chains, `credential_process`, SSO sections — the generated file
  holds web identity sections only. A role chained from a profile is the provider's own
  `assume_role` block, with the profile's role allowed to assume it.

---

## 11. Managed state — S3 behind the HTTP backend

### 11.1 Architecture

```
terraform ──(backend "http")──▶ API Stackd ──(boto3)──▶ S3 (bucket default encryption, §11.3)
                                    └─▶ Postgres: state_versions, state_locks, audit
```

S3 for the bytes, HTTP for the interface: per-job scoped tokens (§11.2) without distributed AWS credentials, visible locking, audit, refusal of a regressive serial.

The API builds one S3 client per process (KMS: one per region), and every AWS client it builds (S3, KMS, STS) has bounded timeouts and standard-mode retries: `STACKD_AWS_CONNECT_TIMEOUT_SECONDS` (5), `STACKD_AWS_READ_TIMEOUT_SECONDS` (30, per socket read, not per transfer), `STACKD_AWS_MAX_ATTEMPTS` (3, first attempt included). Only S3's `NoSuchKey` (or a missing bucket) means "no such object"; any other S3 error is "object storage unavailable" (503) — never read as a missing state, saved plan or log archive.

### 11.2 Endpoints

| Method | Endpoint | Behavior |
|---|---|---|
| `GET` | `/state/v1/{env_id}` | any scope; 200 + latest state (streamed from S3, with its `Content-Length`); **404 only when the environment has no state version** — tofu reads 404 as "no state yet" and would plan from nothing. A version whose object cannot be read is never a 404: S3 not answering (throttled, 5xx, access denied, timeout) → **503** problem+json `Object storage unavailable` (tofu's http backend retries 5xx); S3 answering `NoSuchKey` for it → **500** `State object missing` (restore it from the bucket's versions) |
| `POST` | `/state/v1/{env_id}?ID=<lock_id>` | **`rw` scope only**; body capped at `STACKD_STATE_MAX_BYTES` (64 MiB; **413**, also while streaming), not a JSON state document (or a non-integer `serial`) → **400**; while a lock is held, a missing `ID` or one that is not the held lock's → **423** + holder (no lock held: an ID-less write is accepted — `tofu -lock=false`), refuses regressive serial (409), **403** once the token's run is no longer active, upload S3, `state_version` linked to the run (`NULL` for an import session). These checks run first; the object is then uploaded under a fresh key **with no DB connection or row lock held**, and the checks run again under the run's `FOR SHARE` lock in the transaction that inserts the `state_version` — a write refused there leaves only an orphan object, never a version without its object. S3 failing the upload → **503**, no version |
| `LOCK` | `/state/v1/{env_id}/lock` | `plan` or `rw` scope; the body (tofu's lock info) must carry an `ID` (400 otherwise); 200 or **423** + holder; the lock records the token's `run_id` as its holder run (`NULL` for an import session); **403** once the token's run is no longer active — and, for a `plan` token, once its run has left the plan phase |
| `UNLOCK` | `/state/v1/{env_id}/lock` | `plan` or `rw` scope (a `ro` token never locks); releases the lock only for its holder: the body's `ID` must be the held lock's — missing or different → **423** + holder, like a `LOCK` conflict (tofu always sends the lock info it locked with; `tofu force-unlock <id>` sends that id); 200 if nothing is held; still allowed after the run ended |

These four are the whole Terraform-protocol surface: there is no state deletion route. Breaking a lock whose ID one does not hold is the human **force-unlock**, `DELETE /api/v1/environments/{env_id}/state/lock` (admin, audited `state.force_unlocked`, §12) — never a state token. `GET` on the same path (any member of the env's space) shows the held lock — its holder run and the operation / who / version / created / info fields of tofu's lock info — or `null`; this lock is not `environments.locked`, the env's own lock that keeps the claim away (§7.2).

**A run's lock ends with the run.** When a run reaches a terminal state, `transition()` (§4.2) deletes the lock whose holder run is that run, in the same transaction, and audits `state.lock_released` (actor `system`, target the environment, context `reason = run_ended`, `run_id`, `run_state`, `lock_id`). This is what frees an environment whose worker died mid-plan or mid-apply (`worker_lost`, §3.7) — tofu never got to UNLOCK — instead of failing every later run on it (drift included) with 423 until an admin force-unlocks. Only that run's lock: a lock held by another run, or by a run-less holder (an import session, or a lock recorded before holder runs were tracked), is never touched and keeps the behaviour above — its holder's UNLOCK or the admin force-unlock. It cannot release a lock still in use: a plan token never writes state, and a job holding apply credentials is reclaimed only once the apply window has passed (§3.7), when its `rw` token has expired; a lost worker's late UNLOCK then gets 200 (nothing held) or 423 (a new holder), never another holder's lock.

Auth: Basic (username ignored, `env`), password = JWT `{env_id, run_id, scope, typ: "state", iat, exp}` (HS256, `STACKD_JWT_SECRET`; invalid → 401, another env's → 403), minted at the claim (§7.2) for **one job**, not for the whole run. Its `scope` is fixed at mint time from the job, so a run's plan token and its apply token are different tokens with different rights:

| Scope | Minted for | May call |
|---|---|---|
| `ro` | a **proposed** run's plan job (PR plan, drift §19) and a **read-only command** job (`output`, `show`, `state list/show`, `validate`, `providers`, §4.3) | `GET` only. Its `backend` block carries **no** `lock_address`/`unlock_address`, so tofu's http backend never locks (a `LOCK` would get 403); these commands never lock anyway |
| `plan` | the **plan job** of a `tracked`/`destroy` run (`cred_phase = plan`) | `GET`, `LOCK` (only while the run is `preparing`/`planning`/`checking`), `UNLOCK` — **never `POST`**: `tofu plan`, `-refresh-only` included, takes the lock but never persists state |
| `rw` | a job **holding apply credentials** (`cred_phase = apply`): an **apply** job or a **mutating command** job (§4.3); and the run-less import session (§11.4) | `GET`, `LOCK`, `UNLOCK`, `POST` |

Only an `rw` token writes state: no plan, not even with a leaked or stale plan token, can write state, including during that same run's apply. A plan token cannot take the lock from under that apply either. `exp`: the apply window (`apply_reclaim_window_seconds`, §3.7) for an `rw` job token, 6 h for `ro`/`plan`; 30 min for an import session.

A **run-scoped** token writes state (`POST`) or takes the lock (`LOCK`) only while its run is active: once the run is terminal (e.g. failed as `worker_lost` and its env handed to the next run), a partitioned worker's still-unexpired token gets **403** (defense in depth on top of the TTL). `UNLOCK` stays allowed — harmless, since the run's own lock was already released when it ended (above), and an UNLOCK never frees another holder's lock. Run-less import-session tokens (§11.4) are unaffected — bounded by their own short TTL.

### 11.3 S3 layout

```
s3://stackd-<org>/
  states/{environment_id}/{version_uuid}.tfstate    # bucket versioning ON, default encryption
  logs/{run_id}/{phase}.log.gz
  artifacts/{run_id}/plan-<uuid7>.tfplan | errored.tfstate   # plan.json/outputs.json: not archived yet
```

The bucket is `S3_BUCKET` (default `stackd`). A bucket provisioned beforehand is used as is (set
its versioning and encryption there). The API checks the bucket once per process, on its first
write (again only if a write gets `NoSuchBucket`); a check that fails otherwise than "not found"
(throttled, 5xx, denied) fails the write and creates nothing. When the API creates the bucket itself
(first write, bucket missing), it turns **versioning ON** and sets **default SSE-S3** (`AES256`) encryption on it; an S3
that lacks those calls (Garage, the dev S3, implements neither) keeps the bucket without them and
the API logs a warning (`s3.bucket_setting_unsupported`) instead of failing the write. *Status*:
the API does not request SSE-KMS on its writes yet — encryption at rest is the bucket's default
encryption (PLAN Phase 3).

`artifacts/{run_id}/plan-<uuid7>.tfplan` is the run's **saved plan** (§7.3; one key per upload — runs saved before this layout keep their `plan.tfplan` key, read from `runs.plan_artifact_key` like any other): it holds the run's variable values in clear, sensitive ones included, so the API encrypts it **AES-256-GCM with the application key** before it reaches S3 (layout `nonce(12) || ciphertext || tag`, AAD = `stackd:artifact:<s3 key>` so a blob moved under another run's key does not decrypt) — on top of the bucket's SSE. Its key is recorded on the run (`runs.plan_artifact_key`). **Retention**: it lives only while the run can still be applied. On any transition to a terminal state (`finished`, `failed`, `discarded`, `canceled` — whatever the path: worker event, user, scheduler), `transition()` clears `plan_artifact_key` in the same transaction and the object is deleted once that transaction commits (best effort: a failed delete is logged; the blob stays encrypted and the API serves it to nobody, since only an `applying` run's worker can download it). `plan.json`/`outputs.json` are accepted but not archived yet. `artifacts/{run_id}/errored.tfstate` (§7.3) is encrypted the same way and **not** deleted with the run: it is what an operator recovers a failed state write from.

`managed_state: false` → no HTTP backend injected, the repo keeps its own `backend` block. For a **partial** backend, set either/both (per-env, applied at init in this order — later `-backend-config` wins): `environments.backend_config_file` (repo-relative `.config`/`.tfbackend` path → `-backend-config=<file>`) and `environments.backend_config` (a `{key: value}` map → one `-backend-config=key=value` each, e.g. `bucket`/`key`/`region`/`dynamodb_table`/`use_lockfile`). The inline map is the way to onboard a new tier on shared code without a per-env `.config` file: set its own `key` so it doesn't collide with another env's state. When the env's cloud integration designates a state backend identity, `-backend-config=profile=<state_profile>` comes last, after both (§10.6). Mutually exclusive with the managed HTTP backend. The repo's per-env tfvars files are not backend settings: they are the env's `var_files` (§3.4), managed state or not — the usual "one `<env>.config` + `<env>.tfvars` pair per environment" layout sets `backend_config_file: prod.config` and `var_files: [prod.tfvars]`. Such a backend can be written outside Stackd (an operator's `tofu apply` by hand, another tool): Stackd watches its `serial`/`lineage` and flags such a change on the environment (§19.7).

### 11.4 Importing an existing stack

To adopt a stack that already has remote state into Stackd-managed state (`managed_state: true`):
`POST /api/v1/environments/{env_id}/state/import-session` (admin; 409 unless the env has
`managed_state` on) mints a short-lived (30 min),
run-less `rw` state token and returns a ready-to-use `http` backend config. The operator migrates
their current state with one standard command — `TF_HTTP_ADDRESS=… TF_HTTP_PASSWORD=… tofu init
-migrate-state`, the settings as `TF_HTTP_*` environment variables, never `-backend-config` (tofu
writes those, the token included, into `.terraform/`) — which `LOCK`s, uploads the state via §11.2 (stored as a `state_version` with
`created_by_run_id = NULL`), then `UNLOCK`s. Audited as `state.import_session_created`; the address
uses the public URL (the operator runs locally). Once migrated, the committed code must declare **no**
`backend` block: on a managed-state env the agent adds its own `backend "http" {}` (§7.4), and a
second backend block fails `init`. For stacks that should keep their own backend, use
`managed_state: false` (§11.3) instead — no migration needed.

---

## 12. REST API (main surface)

The routes the API serves (checked against the routers: `grep -rn '@.*router\.' api/app`). `{vid}`,
`{hid}`, `{tid}`… are the child resource's id.

```
# Auth
GET  /api/v1/auth/google/start | /callback ; POST /api/v1/auth/refresh | /logout
GET  /api/v1/auth/me ; POST /api/v1/auth/me/onboarded   # marks the walkthrough seen (server-side)
GET  /api/v1/auth/dev/personas ; POST /api/v1/auth/dev/login   # dev only (STACKD_DEV_AUTH), never
                                                               # mounted when STACKD_ENV=production

# OIDC issuer (workload)
GET  /.well-known/openid-configuration ; GET /oidc/jwks
GET  /api/v1/oidc/keys ; POST /api/v1/oidc/keys/rotate { kms_key_arn? }   # admin; signing keys
                                                   #   (§3.11), rotation audited oidc_key.rotated

# Spaces & memberships (§2.4, Phase F)
GET|POST /api/v1/spaces                                  # create = instance admin; each space carries
                                                         #   `my_role`, the caller's effective role in
                                                         #   it (§2.4; `admin` for an instance admin)
GET  /api/v1/spaces/{id}/overview                        # any member: { stacks, environments }, the
                                                         #   state of the space in one read. Each
                                                         #   environment carries `runs`, newest first,
                                                         #   as view=summary gives them: every run not
                                                         #   over, its last outcome (tracked/destroy,
                                                         #   finished or failed, not scheduled) and its
                                                         #   last finished tracked run. Which of them
                                                         #   stands for it: DESIGN §2.3
GET|PUT  /api/v1/spaces/{id}/aws-profiles              # §10.6; PUT = instance admin
GET  /api/v1/spaces/{id}/aws-profiles/aws-setup?tier=…   # IAM documents for the tiers given (§10.3)
GET|PUT  /api/v1/spaces/{id}/members ; DELETE /api/v1/spaces/{id}/members/{user_id}   # space admin;
                                                         #   `kind` tells a service account

# Service accounts & API tokens (§23) — instance admin
GET|POST /api/v1/service-accounts ; GET|POST /api/v1/service-accounts/{id}/tokens
DELETE   /api/v1/service-accounts/{id}/tokens/{tid}

# Configuration export / import (§22) — space admin
GET  /api/v1/spaces/{id}/export                          # stackd.config document, never a secret
POST /api/v1/spaces/{id}/import[?dry_run=true]           # merge by name, never deletes; report

# External secret sources (§15) — writes admin
GET|POST /api/v1/spaces/{id}/secret-sources ; PATCH|DELETE /api/v1/spaces/{id}/secret-sources/{sid}

# Stacks & environments
GET|POST /api/v1/stacks ; GET|PATCH|DELETE /api/v1/stacks/{id}          # DELETE (stack/env): 409 while
POST /api/v1/stacks/{id}/check-repo                                    #   a run or rollout is active (§3.2)
GET|POST /api/v1/stacks/{id}/environments ; GET|PATCH|DELETE /api/v1/environments/{id}
GET  /api/v1/environments                          # every environment of the caller's spaces
POST /api/v1/environments/{id}/refresh-head        # Git staleness, §9.6

# GitHub connections (§18.2) — admin, except the list (any user, their spaces' connections)
GET  /api/v1/github/apps
POST /api/v1/github/apps/registration { organization?, space_id?, replace_app_id? }
                                                   # → { action_url, manifest }; replace_app_id:
                                                   #   a new App for an existing connection
POST /api/v1/github/apps { code, state }           # exchange GitHub's one-time code; 409 if the
                                                   #   account is already connected, unless
                                                   #   replacing its App
POST /api/v1/github/apps/{id}/sync                 # ask GitHub where the App is installed
PATCH|DELETE /api/v1/github/apps/{id}              # { space_id }; 409 while stacks use it
# Import (§18.7) — writer in the space
GET  /api/v1/github/apps/{id}/repositories ?space_id=
POST /api/v1/github/apps/{id}/detect { space_id, repository, branch }        # creates nothing
POST /api/v1/github/apps/{id}/import { space_id, repository, stacks: [...] } # all or nothing
POST /api/v1/environments/{id}/out-of-band-change/acknowledge   # can_apply; clears the flag (§19.7)
POST /api/v1/environments/{id}/discover-inputs     # shallow clone + HCL parse → placeholder
                                                   #   env variables for required inputs (§20.3)
GET|POST /api/v1/stacks/{id}/variables ; PATCH|DELETE /api/v1/stacks/{id}/variables/{vid}
GET|POST /api/v1/environments/{id}/variables ; PATCH|DELETE /api/v1/environments/{id}/variables/{vid}

# Variable sets
GET|POST /api/v1/variable-sets ; GET|PATCH|DELETE /api/v1/variable-sets/{id}
GET|POST /api/v1/variable-sets/{id}/variables ; PATCH|DELETE /api/v1/variable-sets/{id}/variables/{vid}
GET|POST /api/v1/variable-sets/{id}/attachments ; DELETE /api/v1/variable-sets/{id}/attachments/{aid}
GET /api/v1/environments/{id}/resolved-variables    # what the next run injects (§3.4): layered
                                                    #   entries + dependency entries, shadowed flags

# Hooks (platform)
GET|POST /api/v1/stacks/{id}/hooks ; PATCH|DELETE /api/v1/stacks/{id}/hooks/{hid}
GET|POST /api/v1/environments/{id}/hooks ; PATCH|DELETE /api/v1/environments/{id}/hooks/{hid}

# Notification targets (outbound Slack/webhook)
GET|POST /api/v1/stacks/{id}/notifications ; PATCH|DELETE /api/v1/stacks/{id}/notifications/{tid}
POST /api/v1/stacks/{id}/notifications/{tid}/test
GET|POST /api/v1/environments/{id}/notifications ; PATCH|DELETE /api/v1/environments/{id}/notifications/{tid}
POST /api/v1/environments/{id}/notifications/{tid}/test

# In-app notifications (§17) — the caller's own feed
GET /api/v1/notifications ; POST /api/v1/notifications/read { ids? }   # omitted = all, [] = none
GET /api/v1/notifications/unread-count               # {unread}: unread and not resolved (§17.3)
DELETE /api/v1/notifications/{nid} ; DELETE /api/v1/notifications     # the latter: clear read ones

# Cloud integrations (OIDC)
GET|PUT|DELETE /api/v1/environments/{id}/cloud-integration   # PUT/DELETE: admin
POST /api/v1/environments/{id}/cloud-integration/test    # admin; AssumeRole of every plan role
                                                         #   (default + profiles), 200 {ok, results[]}
GET  /api/v1/environments/{id}/cloud-integration/aws-setup  # IAM documents (§10.3): providers,
                                                         #   trust policies, state role templates

# Runs
POST /api/v1/environments/{id}/runs      { type?, with_downstream?, commit_sha?, secret_overrides?,
                                           targets?, replace? }
                                         # type: tracked (default) | destroy — 422 otherwise;
                                         # targets/replace: resource addresses (§3.5), replace
                                         # tracked only — 422 on an invalid list
POST /api/v1/environments/{id}/commands  { command, args, commit_sha? }     # §4.3 — 400 outside
                                         # the allowlists; force-unlock: admin, 409 on managed state
POST /api/v1/environments/{id}/promote   { from_environment_id }           # §9.7
GET  /api/v1/environments/{id}/runs ?limit=&before=&view=full|summary
                                    # newest first (created_at, id); limit 1–500, default 200; a
                                    # further page: header X-Next-Cursor = the page's last run id,
                                    # passed back as before (400 if no run of this env);
                                    # view=summary omits check_results and variable_provenance;
                                    # both views carry the run relations (§3.5)
GET  /api/v1/runs/{id}              # adds run_group (§9.2) and confirmed_via: user | autodeploy |
                                    # rollout (§21.5); both carry plan_options (§3.5) and the run
                                    # relations ended_by_user_id, triggered_run_ids,
                                    # blocked_by_run_id, waiting_run_ids (§3.5)
POST /api/v1/runs/{id}/confirm | /discard | /cancel   # cancel of an executing run = a stop
                                    # request to its worker (§4.1); can_apply if it holds apply creds
POST /api/v1/runs/{id}/vcs/resync                                          # §18.5
GET  /api/v1/runs/{id}/logs ?phase=&after_seq=&limit=  # hot or archived tier (§5.2); limit:
                                                        # at most that many chunks, by (phase, seq)
GET  /api/v1/runs/{id}/logs/download ?phase=all|<phase> # plain text attachment, streamed (§5.2)
GET  /api/v1/runs/{id}/plan ; GET /api/v1/runs/{id}/checks
WS   /api/v1/ws                     sub: run:{id}, environment:{id}, user:{own id}, rollout:{id},
                                         bulk_plan:{id},
                                         pool:{id} (instance admin: launch_event, §7.6)

# Dependencies
GET|POST /api/v1/environments/{id}/dependencies          # references with mock_value
POST /api/v1/stacks/{id}/dependencies/link-by-name       { upstream_stack_id, trigger_policy? }
DELETE /api/v1/dependencies/{id}
GET /api/v1/environments/{id}/outputs ; GET /api/v1/graph

# Environment clones & rollouts (§21)
POST /api/v1/spaces/{space_id}/environment-clones
POST /api/v1/rollouts ; GET /api/v1/rollouts ; GET /api/v1/rollouts/{id}
POST /api/v1/rollouts/{id}/approve | /retry | /cancel

# Bulk plans (§24)
POST /api/v1/bulk-plans                          { space_id, environment_ids }   # writer
GET  /api/v1/bulk-plans ?space_id= ; GET /api/v1/bulk-plans/{id}
POST /api/v1/bulk-plans/{id}/cancel                                             # writer

# Plan-review comments (§16)
GET|POST /api/v1/runs/{id}/comments ; PATCH|DELETE /api/v1/runs/{id}/comments/{cid}

# Audit (admin)
GET /api/v1/audit ; GET /api/v1/audit/export     # actor_label/target_label, env filter incl. its runs (§6.4)

# Users & permissions
GET   /api/v1/users              # admin
PATCH /api/v1/users/{id}         # admin: role, allowed_tiers, can_destroy, disabled (audited)
GET   /api/v1/users/mentionable  # minimal directory (id/email/display_name) for @mention, any auth

# Tiers (catalog, §2.4) — listing open; create/update/delete admin
GET /api/v1/tiers ; POST /api/v1/tiers ; PATCH|DELETE /api/v1/tiers/{id}   # name: a slug, ≤ 63 chars (§1)

# Workers & execution queue
GET|POST /api/v1/worker-pools ; DELETE /api/v1/worker-pools/{id}       # admin
PATCH /api/v1/worker-pools/{id}    # admin: launch config (§3.7, §7.6) — key write-only; an
                                   #   incomplete on_demand config → 422, errors[].loc per field;
                                   #   labels (§3.7) — the pool's workers relabelled at once
POST /api/v1/worker-pools/{id}/token  # admin: rotate the pool token → pool + token (shown once)
POST /api/v1/worker-pools/{id}/wakeup-probe  # admin: GET {wakeup_url}/probe → {ok, status, error}
GET /api/v1/worker-pools/{id}/launches?limit=  # admin: recent on-demand launches (§7.6); live
                                               #   through the `pool:<id>` WS channel (§5.3)
GET /api/v1/workers
GET /api/v1/queue          # runs in progress + waiting: type, state, created_at, claimed_at,
                           #  worker_id, with computed blocking reason
                           # (env_locked|active_run|claim_backoff|apply_affinity_hold|
                           #  no_compatible_worker|launching|launch_failed) + the run's
                           #  claimable_after / claim_attempts (§7.2 claim backoff: `claim_backoff`
                           #  while claimable_after is ahead) + launch_error (§7.6: `launch_failed`
                           #  — every on-demand pool that could take it backing off after failed
                           #  launches — → the latest failed launch's error; `launching` → its
                           #  last wake-up failure). no_compatible_worker, launching and
                           #  launch_failed only consider the pools of the run's own space (§7.2)
POST|GET /api/v1/workers/{id}/diagnostics   # admin: read-only debug bundle (via heartbeat, §7.1)

# Observability
GET /healthz               # unauthenticated liveness probe
GET /metrics               # unauthenticated Prometheus scrape (§20.1)
GET /api/v1/health         # any auth: status, env (STACKD_ENV), version, DB, workers (online +
                           #   heartbeat; per worker: id, name, pool_id, pool, pool_labels, labels,
                           #   status, online, last_heartbeat_at, seconds_since_heartbeat, runner,
                           #   version, launch_id — set on a one-shot worker, §7.6), active/queued
                           #   runs, recent errors; `version` is the API's package version.
                           #   Database unreachable: `status: degraded` with empty lists, for a
                           #   caller with a valid access token (signature checked, no DB read);
                           #   an API token (§23) can't be checked then → 503
GET /api/v1/logs           # admin: structured JSON buffer, filters level/logger/event/worker_id/
                           #   run_id/request_id/q, limit

# State
GET /api/v1/environments/{id}/state/versions
GET /api/v1/environments/{id}/state/lock                 # the held state lock or null (§11.2):
                                                         #   lock_id, run_id (holder run), locked_at,
                                                         #   operation/who/version/created/info from
                                                         #   tofu's lock info; membership-gated read
POST /api/v1/environments/{id}/state/import-session      # admin, audited (§11.4)
DELETE /api/v1/environments/{id}/state/lock              # force-unlock (admin, audited)

# Webhooks
POST /api/v1/webhooks/github                             # HMAC + X-GitHub-Delivery anti-replay (§13)

# Worker API (agents — detail §7)
POST /worker/v1/register | /heartbeat | /deregister | /jobs/claim
POST /worker/v1/jobs/{id}/events | /jobs/{id}/logs
PUT  /worker/v1/jobs/{id}/artifacts/{name}               # plan.tfplan (saved plan) | plan.json |
                                                         #   outputs.json | errored.tfstate (§7.3)
GET  /worker/v1/jobs/{id}/artifacts/plan.tfplan          # the apply job's saved plan (§7.3)
POST /worker/v1/commands/{id}/result        # result of a downstream command (diagnostics…)
POST /worker/v1/launches/{id}/token         # launcher, pool token: a single-use stkl_ registration
                                            #   token for an on-demand launch (§7.6)
POST /worker/v1/launches/{id}/status        # launcher, pool token: launched | failed (§7.6)

# State backend HTTP (Terraform — detail §11)
GET|POST /state/v1/{env_id} ; LOCK|UNLOCK /state/v1/{env_id}/lock
```

Specified but **not served yet**: `GET /api/v1/run-groups/{id}` (§9.4).

---

## 13. Security — summary

| Surface | Measure |
|---|---|
| Human auth | Google OIDC + PKCE, JWKS/nonce, `hd` restriction (fail closed: an empty `STACKD_ALLOWED_DOMAINS` admits nobody, and a production API refuses to start without one, §2.1), rotating refresh |
| Cloud credentials | **OIDC workload by default**: tokens signed per run/phase, trust policies on claims, session name = run_id (CloudTrail ↔ Stackd audit). Static = fallback |
| OIDC signing key | KMS (`kms:Sign`, required in production unless explicitly acknowledged) or AES-GCM in the DB (`oidc_signing_keys` §3.11), rotation with overlap and automatic retirement, short token TTL. `sub` wildcard allowed **only** on the stack segment; never on `tier` nor `phase` (§10.3) |
| Static secrets | AES-256-GCM, write-only, decrypted at claim, masked in the logs |
| Repo credential | token or SSH deploy key (§3.1): write-only, AES-256-GCM, never returned nor exported (`has_repo_secret`); a key is validated (no passphrase, SSH URL only) and never echoed in an error; on the worker the clone and `init` only — the key a `0600` file outside the checkout while they run, `IdentitiesOnly`; the token as git config scoped to the repo's host, written nowhere — masked in the logs (the token also percent-encoded, the key line by line, §7.2); never sent to the VCS API as a PAT when it is a key (§18.2) |
| Hooks | platform hooks not bypassable by PR; repo hooks without `sensitive_env` **nor cloud credentials**, with an allowlisted env, a masked `plan.json`, and no saved plan, tfvars, OIDC token file, AWS config file, repo token or deploy key on disk while they run; the repo credential (token or deploy key) in no hook's env, platform hooks included — it reaches the clone and `init` only (§8.3); the agent's `STACKD_*` settings reach no hook nor tofu; masking of sensitive values in their stdout; the process group killed when the hook exits, or past its 10 min timeout; a failing `fail` check stops the job at any stage (§8.3); on the `docker` runner each hook in its own container, a repo hook seeing the checkout only (§7.4). repo hooks at the `*_apply` stages only on a tier that allows them (`repo_hooks_at_apply`, off by default) |
| Mocks | apply forbidden by default (`allow_mock_apply=false`), badge, audit `mock_consumed` |
| External secrets | provider bootstrap credential AES-256-GCM write-only (`secret_sources.bootstrap_secret_encrypted` §15.1); live values fetched at claim, never persisted, masked; **fallback value (static or break-glass override) forbids apply by default** (`allow_fallback_apply=false`), badge, audit `secret.fallback_used` (§15); a break-glass override only for a `break_glass` reference (else 422), sealed on its run and wiped at the run's terminal state (§15.4) |
| Workers | revocable tokens, no incoming port; **space isolation**: a pool's workers, on-demand ones included, only get runs of stacks in the pool's own space (§7.2, §7.6) — labels route within a space (isolated prod pool); production accepts the `docker` runner, and `isolated` on one-shot workers only (§7.4); tool binaries verified by signature then checksum when the runner images are built, and those images run only by digest (§7.4, supply-chain). The `local` runner (dev) runs the binary on its PATH, at the stack's version |
| State | S3 via the API only, encrypted at rest by the bucket's default encryption (SSE-S3 when the API creates the bucket, §11.3); per-job state tokens scoped `ro` (proposed runs, read-only commands) / `plan` (lock, never write) / `rw` (apply, mutating command, import session), refused once their run is terminal; handed to tofu only, as `TF_HTTP_*` env (§11.2); a run's lock released (audited) when the run ends; audited force-unlock |
| Saved plans | the reviewed `plan.tfplan` is AES-256-GCM-encrypted by the API (AAD bound to its S3 key), served only to the run's apply job, applied as-is (never re-planned), deleted on any terminal state (§7.3, §11.3) |
| Outbound notifications | https only; the host must resolve to public addresses only; the POST dials the vetted IP (Host/SNI/certificate stay on the hostname), ignores env proxies (`HTTPS_PROXY`…) by design, never follows redirects |
| Apply permissions | tier per env × `allowed_tiers` set per user (§2.4, configurable catalog, non-linear); distinct `can_destroy`; double lock with the OIDC trust policy on the tier name |
| Protected envs | autodeploy forbidden and 4-eyes (also automatic on a tier flagged `requires_four_eyes`, e.g. `prod`), never bypassed (cascade included); the *right* to apply comes from the tier, not from `protected`. A rollout's approval (§21.5) counts as the human decision only for creates-only plans in an environment never applied, approved under four-eyes, and only while the environment's tier, `protected` and four-eyes are what the approver saw |
| Proposed runs | plan-only, state RO, mocks allowed; **secrets not injected**: repo code runs inside tofu (§7.4), and a pull request's has not been reviewed. The claim drops every sensitive variable, of either kind, and every external secret reference (§15, not even fetched) — so nothing of them is in `sensitive_env`, the tfvars, or `mask_values`; the run's `variable_provenance` keeps their names only, as `withheld:<layer>`, so that the run page and the pull request (§18.4) say what the plan lacked. One the plan needs gets no value, never a stand-in: tofu uses the variable's default in the repo, or fails with `No value for required variable`. Kept, as a plan needs them: the **plan role**'s OIDC credentials (read-only by design, §10.3 — scope it so), the `ro` state token (the state itself is readable: it can hold secrets of its own), the repo credential, for the clone and `init`'s module downloads (no hook gets it, §8.3) — the pull request chooses the module sources `init` fetches, so it can read whatever that credential can: keep it read-only and scoped to the repositories the stack needs (a deploy key is per repository). A drift run (§19), a proposed run of the env's last applied commit, keeps the secrets, and so does a bulk plan's run (§24), a proposed run of the env's own branch. **Decided: no opt-in.** A per-environment opt-in giving proposed runs the secrets was specified and is rejected: it would hand them to unreviewed code |
| GitHub App | private key and webhook secret AES-256-GCM, never returned, logged nor exported; tokens minted per use, down-scoped to the repositories and permissions it needs, ≤ 1 h, sent to the configured GitHub host only, masked in the job logs; registration bound to the admin who started it by a signed `state` (≤ 1 h); the `installation_id` GitHub puts in the browser's URL is never read (§18.2) |
| Webhooks | HMAC SHA-256 (secret per stack, `stacks.webhook_secret_encrypted` §3.1 — the stacks fed by one repo webhook share its value; the App's own for a `github_app` stack, §18.2); anti-replay 5 min on the `X-GitHub-Delivery` id (below) |
| Sessions | access JWT 15 min in Bearer header; refresh httpOnly `SameSite=Strict` + CSRF double-submit, rotation with reuse detection → family revocation (§2.5) |
| Encryption at rest | AES-256-GCM, random 96-bit nonce per value, never reused (§1) |
| Rate limiting | Google callback + `/auth/refresh`, `/webhooks/github`, `discover-inputs` and the GitHub `detect` (one shared bucket), `wakeup-probe`: per-IP token buckets, per replica (§20.3). Worker register/claim are not throttled yet; hardening Phase 7 |
| Audit | append-only **at the DB level** (INSERT-only role + anti-update/delete trigger §6.1), denormalized, transactional, 2 years |

**Webhook anti-replay** (`POST /api/v1/webhooks/github`). Once the HMAC verifies, the delivery's
`X-GitHub-Delivery` id is recorded in `webhook_deliveries (delivery_id text PK, received_at)`, in
the request's transaction:

- **Same id within 5 min → `200 {"matched": n, "triggered": 0, "duplicate": true}`**, nothing done.
  A 2xx, not a 409: the delivery was already handled, so the receiver is idempotent, and GitHub (or a
  proxy retry) does not show a handled event as a failed one; the body says why nothing happened.
  GitHub's **Redeliver** reuses the id: within the window it is this no-op, past it the delivery is
  processed again (a deliberate operator action). A delivery that failed (5xx) rolled its record
  back, so its redelivery is processed.
- **No `X-GitHub-Delivery` (or one over 128 chars) → 400** — GitHub always sends one, so a request
  without it is not GitHub's; accepting it would make the check optional for a replayer.
- Recorded only **after** the HMAC check: an unauthenticated caller can't burn a real delivery's id
  (a bad signature stays a 401). Concurrent copies of one id serialize on its row.
- Ids past the window are purged by the daily retention task (§7.5).
- **Limit**: GitHub signs the body only — neither the delivery id nor a timestamp — so this stops
  duplicate and replayed deliveries carrying their id, not an attacker who holds a captured,
  signed body and forges a new id. The per-stack HMAC secret (and TLS) remains the control.

---

## 14. Tests — minimal strategy

- **API unit tests**: transitions (`can_apply` per tier including apply-everywhere-except-prod, `can_destroy`, auto 4-eyes on a `requires_four_eyes` tier or a `protected` env **and its human-triggerer-only scope**, mock-apply blocking, warn → forced confirmation), 6-layer variable resolution + provenance (space-scoped attachments), a proposed run's claim payload carrying no secret (a tracked or drift run's still does), hook merging (platform→repo order; `*_apply` repo hooks skipped on a tier without `repo_hooks_at_apply`, §8.3), check results kept with their stage across the plan and apply jobs (a job failing on no check included, its warnings audited), an `after_apply` failure recording outputs and clearing drift without cascading, cycle detection, multi-parent cascade (§9.2), the rollout gate (§21.5: creates-only on a never-applied env, the pinned commit, four-eyes and member changes re-checked at auto-confirmation, a cancel racing the gate, the rollout-then-run lock order), mock resolution (real > mock > error), signature/claims of workload tokens (tier segment in the `sub`, wildcard limited to the stack segment), Google id_token validation, **refresh rotation + reuse detection → family revocation**.
- **Integration**: Postgres testcontainers; **concurrent claim → only one wins, the loser catches `23505` and re-polls**; HTTP backend with real `tofu` + Garage; log idempotency; **masking of sensitive values (`tfvars` + env) in a hook's stdout**; `after_plan` hook that reads plan.json; **WS fan-out via `LISTEN/NOTIFY`**; **single execution of a periodic task under advisory lock with 2 replicas**; AssumeRoleWithWebIdentity against a mock STS (moto).
- **E2E**: the live compose stack + fixture repos (built-in `terraform_data`, no provider) → on a throwaway copy of the demo graph, a 2-stack cascade **with mocks** (mocked plan → upstream apply → real cascade), the role/mock gates, and the `run.confirmed` audit actor (DEV §7).
- **Agent**: exit codes (a plan only on 0/2) and the plan JSON failing closed, secret masking and the masked `plan.json`, hooks at every stage and from both sources (`fail` stops the job, `warn` goes on, the timeout kills the process group, a background process dies with its hook), what a repo hook can read (no saved plan, tfvars, OIDC token file, AWS config file or repo token; an allowlisted env), the `STACKD_*`-free env of tofu and platform hooks, saved-plan upload and fail-closed apply, commit pinning, the `TF_HTTP_*` backend env (tofu only), the command time budget from `cred_phase`, token encoding in clone URLs, writing the OIDC token and the AWS config file of named profiles (§10.6) and exporting the env vars.

---

## 15. External secret sources (post-MVP)

> Status: **post-MVP**, additive. This section extends the variable model (§3.3), the claim
> build (§7.2) and the security model (§13). It reuses the mock apply-gate pattern (§9.3)
> verbatim — read it first; everything here is the same shape applied to externally-sourced
> secrets instead of mocked outputs.

### 15.1 Goal and model

A sensitive variable can carry its value **by reference** to an external secrets manager instead
of storing the value in Stackd. At claim build the platform resolves the reference to a live value,
injects it into the job exactly like any other sensitive variable, and **never persists it**. This
is a security upgrade over a stored `value_encrypted`: no secret at rest in our DB, automatic
rotation, single revocable bootstrap credential per source.

The provider is abstracted — Proton Pass is the first concrete implementation, others (HashiCorp
Vault, AWS Secrets Manager, GCP Secret Manager, 1Password Service Accounts, Doppler, Infisical)
plug into the same interface.

**New table `secret_sources`** (scoped per space, §3.0):

```sql
CREATE TABLE secret_sources (
    id                        uuid PRIMARY KEY DEFAULT uuidv7(),
    space_id                  uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    name                      text NOT NULL,
    provider                  secret_provider NOT NULL,   -- enum: proton_pass (the only one implemented; vault | aws_secrets_manager | ... to come)
    config                    jsonb NOT NULL DEFAULT '{}',-- non-sensitive: e.g. proton {server,vault_scope}; vault {address,mount,auth}
    bootstrap_secret_encrypted bytea NOT NULL,            -- AES-256-GCM, write-only: Proton PAT / AI Access Token, Vault token, ...
    created_by_user_id        uuid REFERENCES users(id),
    created_at                timestamptz NOT NULL DEFAULT now(),
    updated_at                timestamptz NOT NULL DEFAULT now(),
    UNIQUE (space_id, name)
);
```

`bootstrap_secret_encrypted` follows the §1 encryption-at-rest rule and is **never returned** by
the API (write-only, like `stacks.webhook_secret_encrypted`).

**Variable extension** (`variables`, §3.3) — a third value source alongside `value` /
`value_encrypted`:

```sql
ALTER TABLE variables ADD COLUMN secret_source_id          uuid REFERENCES secret_sources(id) ON DELETE RESTRICT;
ALTER TABLE variables ADD COLUMN secret_ref                text;   -- provider locator, e.g. Proton "pass://vault/item/field"
ALTER TABLE variables ADD COLUMN secret_fallback_mode      secret_fallback NOT NULL DEFAULT 'error';  -- error | static | break_glass
ALTER TABLE variables ADD COLUMN secret_fallback_encrypted bytea;  -- AES-256-GCM, only for mode=static
-- exactly one value source; a referenced variable is implicitly sensitive
ALTER TABLE variables ADD CONSTRAINT variables_one_value_source CHECK (
    (value IS NOT NULL)::int
  + (value_encrypted IS NOT NULL)::int
  + (secret_source_id IS NOT NULL)::int = 1
);
-- ON DELETE RESTRICT: a source in use can't be dropped out from under live variables.
```

A variable with `secret_source_id` is treated as `sensitive=true` regardless of the flag.

**A reference stays in its space.** `secret_source_id` must name a source of the variable's own
space — the stack's for a stack or environment variable, the set's for a variable-set variable — on
create and on every update that re-points it; otherwise **404** `Secret source not found` (another
space's source is answered like a missing one, its existence not confirmed). At claim, a reference
whose source is not in the environment's space (a row predating the check) fails the run closed,
`secret_unavailable:{var}`, with no fallback.

### 15.2 Resolution order (real > fallback > error)

At claim build (`build_job_payload`, §7.2), reference variables resolve **after** the existing
layered resolution (§3.4), by calling the provider:

1. **Provider reachable, secret found** → use the live value. `variable_provenance[name] =
   "secret:{source_name}"`. No audit event on success (would be noisy — successes are implicit in
   the run; only failures and fallbacks are audited).
2. **Provider unavailable / timeout / not-found** → apply `secret_fallback_mode`:
   - `error` (**default**) → the claim resolution fails: the run transitions to `failed` with
     reason `secret_unavailable:{var}`; the claim returns no job and the worker re-polls. Fail-closed.
   - `static` → use `secret_fallback_encrypted` (the operator-chosen value). Sets
     `run.used_secret_fallback = true`, provenance `secret_fallback:{source_name}`, audit
     `secret.fallback_used`.
   - `break_glass` → no stored value: the run can only proceed if the trigger carried an inline
     override (see §15.4). Without one it behaves like `error`.

This is the same `real > mock > error` precedence as §9.3, with "fallback" in the middle slot.

A provider fetch has a short timeout (default 10 s); a slow source counts as unavailable. Resolved
values are **never cached to disk or DB** — caching would re-introduce a secret at rest; an
optional in-process memoisation lives only for the duration of one claim build.

### 15.3 Where resolution runs

**v1: API-side.** The platform resolves references during claim build and injects the live value
into the existing payload fields — `sensitive_env` / `tfvars_json` — and the literal into
`mask_values` (§5.1). **No worker or claim-payload schema change**: a resolved reference is
indistinguishable downstream from a stored sensitive variable. The bootstrap credential stays on
the API host and is never shipped to a worker. For Proton Pass this means the API host runs
`pass-cli` (headless, authenticated by the source's PAT / AI Access Token); for Vault/ASM it is a
plain HTTPS call.

**Future: worker-side** (mirrors OIDC→STS, §10.4) — ship `{provider, config, scoped_token,
secret_ref}` in the claim and let the worker fetch locally, so the value never transits the API.
Deferred: it widens bootstrap-credential exposure to every worker and complicates the fallback path,
for a marginal gain over the masked API-side flow. Noted here so the payload contract can grow
compatibly.

### 15.4 Break-glass override (operator-supplied value)

When a source is down and the operator must ship anyway, the run **trigger** accepts an inline
override, used for that run only: it is sealed AES-256-GCM on the run
(`runs.secret_overrides_encrypted`, never returned) and read back at its claims:

```
POST /api/v1/environments/{id}/runs
  { ..., "secret_overrides": { "<variable_name>": "<value>" } }
```

- **Permission**: supplying an override is an apply-affecting bypass → requires
  `can_apply(user, env)` (§2.4). It is rejected unless the targeted variable's
  `secret_fallback_mode = break_glass` (a source must opt in to being overridable): every name in
  `secret_overrides` must be a secret reference resolved for the env with that mode, else **422**
  (after the 403 permission check; the error lists the names, never a value) and no run is created.
- **Lifetime**: the sealed overrides stay on the run only while a job may still claim them;
  `transition()` wipes `runs.secret_overrides_encrypted` when the run reaches a terminal state,
  alongside the saved plan (§11.3).
- The override value is injected like a sensitive variable, added to `mask_values`, and sets
  `run.used_secret_fallback = true`, provenance `secret_override:{source_name}`.
- Audit `secret.fallback_overridden` (target: the run), `context = {variable, source}` — **the value itself
  is never written to the audit context** (§6.1).

No new run state is introduced: break-glass reuses the trigger path, so `transition()` legality
(invariant) is untouched.

### 15.5 Apply gate (mirrors §9.3)

A value produced by any fallback is **not the real secret** (it may be stale or operator-chosen), so
it must not reach prod silently:

```sql
ALTER TABLE runs         ADD COLUMN used_secret_fallback bool NOT NULL DEFAULT false;
ALTER TABLE environments ADD COLUMN allow_fallback_apply bool NOT NULL DEFAULT false;
```

`confirm_run()` enforces, in the same place as the mock gate:

```python
if run.used_secret_fallback and not env.allow_fallback_apply:
    raise ProblemException(409, "Apply disabled",
        "This run resolved a secret via fallback (allow_fallback_apply is off).")
```

The UI shows a provenance badge on any value sourced from a fallback (DESIGN — same treatment as the
mock badge). Plan of a `used_secret_fallback` run is always allowed; only apply is gated.

### 15.6 Audit taxonomy additions (extends §6.2)

```
secret_source.created / secret_source.updated / secret_source.deleted / secret_source.token_rotated
secret.fallback_used          -- static fallback consumed (provider was down)
secret.fallback_overridden    -- operator supplied a break-glass value
```

A run failed because a reference could not resolve and no fallback applied is audited as
`run.apply_failed` with context `reason: secret` (§6.2), not by a dedicated `secret.*` action.

Successful live resolutions are intentionally **not** audited (volume); the run's
`variable_provenance` already records `secret:{source}` per variable.

### 15.7 Proton Pass binding

- `provider = proton_pass`; `config = {server?, vault_scope?}`; bootstrap credential = a Proton
  **Personal Access Token** or **AI Access Token**, scoped to the relevant vault/items (no account
  password). `secret_ref` uses Proton's URI form `pass://vault/item/field`.
- Integration runs `pass-cli` on the resolver host (API for v1); the binary must be present in the
  API image and is verified by checksum (supply-chain, §7.4). The production image installs it when built with
  `PASS_CLI_URL` + `PASS_CLI_SHA256` (both, or the build fails; a checksum mismatch fails it too);
  built without, it has no `pass-cli` and a `proton_pass` reference fails closed (§15.2).
- The Proton end-to-end model is preserved: decryption happens client-side via the token, Stackd
  only ever holds the (encrypted-at-rest) token and the reference, never the user's master key.

### 15.8 Invariants preserved

1. Secrets never logged nor returned in clear (invariant §13.3): live value, static fallback and
   break-glass override all enter `mask_values`; `bootstrap_secret_encrypted` and
   `secret_fallback_encrypted` are write-only.
2. Every mutating action audited in the same transaction (§6.3): source CRUD and fallback events.
3. A non-real value cannot be applied silently (§9.3 parity): `used_secret_fallback` ×
   `allow_fallback_apply`.
4. Run state only changes through `transition()` (invariant §4.2): no new state; failure path uses
   `→ failed`, break-glass uses the normal trigger path.

---

## 16. Plan review — comments & highlights (post-MVP)

> Status: **post-MVP**, additive. Turns the approval gate into a collaborative review: an open
> discussion thread on a run, with comments optionally **anchored** to a part of the plan. Built on
> existing substrate — immutable run logs (the anchor target), `LISTEN/NOTIFY` (live updates, §5.3),
> the approval gate (§4). No run-state change; `transition()` is untouched.

### 16.1 Model

```sql
CREATE TABLE run_comments (
    id                  uuid PRIMARY KEY DEFAULT uuidv7(),
    run_id              uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    parent_id           uuid REFERENCES run_comments(id) ON DELETE CASCADE,  -- thread reply
    author_user_id      uuid REFERENCES users(id),
    author_email        text,            -- denormalized, readable if the user is later removed
    body                text NOT NULL,
    anchor              jsonb,           -- NULL = general comment; else a polymorphic anchor (§16.2)
    resolved_at         timestamptz,
    resolved_by_user_id uuid REFERENCES users(id),
    created_at          timestamptz NOT NULL DEFAULT now(),
    edited_at           timestamptz
);
```

Comments are **per run** — each plan is a distinct artifact, so a new run starts a fresh discussion.

### 16.2 Anchors (polymorphic)

An anchor pins a comment to a part of the plan. Two kinds (a comment with no anchor is a general
thread):

```jsonc
// v1 — a range of plan log lines (the rendered, already-masked plan output)
{ "kind": "plan_line", "phase": "planning", "seq": 3, "line_start": 12, "line_end": 14,
  "snippet": "~ aws_s3_bucket.logs" }
// v2 — a Terraform resource address (from the structured plan.json)
{ "kind": "resource", "address": "aws_s3_bucket.logs", "action": "update" }
```

The `plan_line` anchor targets `run_logs` (`(run_id, phase, seq)` is immutable and idempotent, §5.2),
so the anchor is stable for the life of the run. The `snippet` is copied from the **masked** log line
(`run_logs.lines[].msg`), so an anchor can never carry a secret (invariant §13.3). `resource` anchors
(v2) require serving the structured plan; the column is polymorphic so v2 needs no migration.

**Rendering**: `plan_line` threads render **inline** in the log viewer, directly under their line
(progressive, line-level review — like PR-review comments), with a hover affordance per line to open
an inline composer. General (unanchored) and `resource` threads live in a separate Discussion panel.

### 16.3 API

`/api/v1/runs/{run_id}/comments` — listing & posting are open to anyone who can read the run
(collaboration, reader+ in its space); editing a body is author-only; resolving a thread needs the
author or `role ∈ {approver, admin}`; deleting needs the author or admin. The role is the
**effective** one in the run's space (§2.4), not the user's instance default.

| Method | Path | Who | Effect |
|---|---|---|---|
| GET | `/comments` | reader+ | list (oldest first; replies carry `parent_id`) |
| POST | `/comments` | reader+ | create `{body, anchor?, parent_id?}` — one level of replies: `parent_id` names a root comment (a reply to a reply → 422) |
| PATCH | `/comments/{id}` | author / approver | edit `body` (author) and/or `resolved` (author or approver+) |
| DELETE | `/comments/{id}` | author / admin | delete (cascades replies); a root with replies: admin only (409 otherwise) |

Every create/edit/delete/resolve emits a light `pg_notify('run_<id>', …)` (§5.3) so the run page's
existing WS subscription invalidates `["run-comments", run_id]` and the thread updates live.

Each of them is also audited in the same transaction (§6.3): `comment.created`, `comment.updated`
(a body edit), `comment.resolved` / `comment.reopened` (`resolved` set true / false), and
`comment.deleted` — `target_kind = comment`, `target_id` = the comment, context `run_id`, plus
`parent_id` for a reply and `anchor_kind` for an anchored comment. **Never the body**: it is free
text a reviewer may have pasted anything into. A PATCH changing both body and `resolved` writes
both events. Deleting a root records its own `comment.deleted` only (its replies go with it).

### 16.4 Interaction with the gate

**Advisory** at v1: the run page shows the count of open (unresolved) threads next to the Confirm
button; it does **not** block. (`can_apply` and the §9.3/§15.5 gates are untouched.) A future opt-in
env flag could make confirm require all threads resolved — deliberately deferred.

### 16.5 Invariants preserved

1. No run-state change — comments are a side record; `transition()` (invariant §4.2) is untouched.
2. Snippets come from already-masked log lines, so no secret leaks (invariant §13.3).
3. Live updates reuse `LISTEN/NOTIFY` (§5.3) — no new transport.
4. Every mutation writes its `comment.*` audit event in the same transaction (§6.3), without the
   body.

---

## 17. In-app notification center (post-MVP)

> Status: **post-MVP**, additive. The **inbound** counterpart to the outbound Slack/webhook outbox
> (`notification_outbox`, §7.5): a per-user inbox surfaced as a bell in the UI. Side records only — no run-state
> change (`transition()` untouched), live over the existing `LISTEN/NOTIFY` transport (§5.3).

### 17.1 Model & events

`user_notifications` (per user): `user_id`, `kind`, `run_id?`, `comment_id?`, `context jsonb`,
`read_at?`, `created_at`. `kind ∈ approval_request | run_finished | run_failed | comment_reply |
mention | drift_detected | out_of_band_change | rollout_paused | rollout_succeeded | rollout_failed |
rollout_upstream_changed` (`drift_detected`: §19.4; `out_of_band_change`: §19.7, the detecting
run, context `{environment_id, environment, tier, expected_serial, observed_serial}`; the
`rollout_*` ones: §21.7, context `{rollout_id, name, …}`, no `run_id`). Each row is created **in the same transaction** as its trigger:

- **`transition()`** (§4.2): `→ unconfirmed` fans out `approval_request` to every eligible approver
  — the users who pass `can_apply` on the env (§2.4), evaluated with their **effective** space
  membership (members of the env's space, instance admins included); a `destroy` run additionally
  requires `can_destroy`; excluding the triggerer. `→ finished` / `→ failed` notify the run's human
  triggerer (`run_finished` / `run_failed`); `canceled` and `discarded` notify nobody.
- **comment create** (§16): a reply notifies the root author; `@mention` tokens (matched against a
  user's email local-part or full email) notify the mentioned users. Never the author, and only a
  user who can read the run — an enabled member of its space or an instance admin (§2.4): a reply
  or a mention of anyone else notifies no one (the notification would leak the run). The composer
  offers `@` autocomplete from `GET /users/mentionable` (a minimal directory readable by any auth),
  inserting `@<email-local-part>` so it resolves against the parser.
- **rollouts** (§21.7): `advance_rollout()` notifies the rollout's creator and approver of a pause or
  a change of pause reason (`rollout_paused`) and of the end (`rollout_succeeded` /
  `rollout_failed`); the cascade (§9.2) notifies them of an upstream applied under a member that
  already planned (`rollout_upstream_changed`). A member run is an ordinary run for the
  `transition()` notifications above (its triggerer is the rollout's creator).
- **bulk plans** (§24): their runs notify nobody, in-app or outbound — the report is the one place to
  read them.

### 17.2 Live delivery — private per-user channel

`notify()` emits `pg_notify('user_<uid>', …)` alongside the row. The WS hub maps a `user:<id>`
subscription to `user_<id>` **only for the connecting user's own id** (`channel_for(sub, user_id)`,
§5.3) — the feed is private; you cannot listen on someone else's signals. The bell subscribes to its
own channel and invalidates the `["notifications"]` query on any signal (no payload trusted).

### 17.3 API

`GET /api/v1/notifications` (current user, newest first, capped at 50) ; `POST /api/v1/notifications/read`
(`{ids?}` — the listed ids of the caller's own; `ids` omitted marks all of the user's unread as read,
`ids: []` marks nothing).
Each item carries, computed at read time:

- `run_state` — the current state of its run (null without a run, or when the run is gone).
- `resolved` — the thing it asked for is settled: an `approval_request` whose run has left
  `unconfirmed` (confirmed, discarded, canceled, superseded…), an `out_of_band_change` whose
  environment is no longer flagged (§19.7). Always false for the informational kinds.

`GET /api/v1/notifications/unread-count` → `{"unread": n}`: the caller's unread items that are not
resolved, counted among the feed's 50 most recent — the bell's badge, so a settled approval no longer counts. Opening the bell marks all read.
`DELETE /api/v1/notifications/{id}` dismisses one of the caller's own; `DELETE /api/v1/notifications`
clears the caller's already-read ones (unread ones are kept).

### 17.4 Invariants preserved

1. No run-state change — notifications are a side record; `transition()` (invariant §4.2) untouched.
2. Same-txn write (invariant §6.3 spirit): a rolled-back trigger emits no notification (NOTIFY is
   transactional).
3. The per-user channel is access-scoped to self; the WS payload is a content-free signal (§5.3).

## 18. VCS feedback loop — PR comment + commit status (post-MVP)

> Status: **shipped** (Phase A). Closes the review loop: a PR shows its plans *in GitHub* — **one**
> commit status and **one** PR comment, whatever the number of stacks and environments it concerns.
> **Auth: a GitHub App** connected in a few clicks (§18.2), or the stack's own token. A VCS post-back
> is never a source of truth: a VCS outage leaves the runs correct. The Checks API is deferred to Phase I.

### 18.1 Model

`pull_requests` (migration 0057) — what spans the runs of a PR. Keyed by the repository, not by a
space: GitHub shows one commit and one conversation, whatever Stackd splits the repository into.
`id`, `owner`, `repo` (lower case), `number`, unique together; `base_ref`, `head_sha`; `event_at?`
(`updated_at` of the last event taken, to recognize a late one); `stack_ids uuid[]` (the stacks whose
credential authenticated an event); `pending_stack_ids uuid[]` (those of them still to plan for
`head_sha`, §18.3), `plan_attempts`, `next_plan_at`, `plan_error?`; `comment_id bigint?` (the PR's
comment, edited in place); `created_at`, `updated_at`.

`runs` (add): `pull_request_id uuid?` (the PR a `proposed` run reports to), `pr_number int?`,
`vcs_provider text?` (`'github'` — enum-by-string, gitlab/bitbucket later), `vcs_head_sha text?` (the
PR head it plans).

`vcs_outbox` (transactional outbox, same shape as the notification outbox §7.5): `id`, either
`run_id` + `to_state` (a run moved) or `pull_request_id` (the PR was planned, or could not be),
`attempts`, `next_attempt_at` (retry schedule, §7.5), `created_at`, `sent_at?`, partial index on
`(next_attempt_at, created_at) WHERE sent_at IS NULL`. (`notification_outbox` has the same
columns plus `delivered_target_ids uuid[]`.)

### 18.2 Auth — GitHub App, or a token

**GitHub App** (`repo_auth_kind=github_app`) — the recommended way. Nobody creates, copies or rotates
a token: an instance admin clicks **Connect GitHub**, and Stackd registers a **private** App in their
GitHub account through GitHub's *manifest flow*.

`github_apps`: `id`, `space_id?` (the space whose stacks may use it; null = every space), `app_id`
(unique), `slug`, `owner_login` (unique, case-insensitive), `html_url`, `private_key_encrypted`,
`webhook_secret_encrypted?`, `installation_id?`, `created_at`, `updated_at` (migration 0055). A private
App can only be installed on the account that owns it: one App per account, one installation per App.
A stack names no App: the account in its `repo_url` does.

1. `POST /github/apps/registration` returns GitHub's URL and the manifest; the browser posts it there as
   a form. The admin confirms on GitHub, which sends the browser back to `<app url>/github/callback`
   with a one-time `code`. The landing page is the **SPA**, not the API: the session cookies are
   `SameSite=Strict` (§2.5) and the access token lives in its memory.
2. The SPA sends `code` and `state` to `POST /github/apps`; the API exchanges the code for the App's key
   and webhook secret. `state` is a signed JWT (≤ 1 h) bound to the admin who started and carrying the
   chosen space: an answer to anyone else's request is refused.
3. The SPA opens the App's install page, where the admin **chooses the repositories**. GitHub then
   returns to `<app url>/github/installed`. Its `installation_id` parameter is forgeable, so it is
   ignored: `POST /github/apps/{id}/sync` asks GitHub, as the App, where it is installed. GitHub's
   signed `installation` event has the same effect, and also only triggers that question — a replayed
   event cannot bring back an old installation.

**Permissions**: `metadata:read`, `contents:read`, `statuses:write`, `pull_requests:write`; events `push`
and `pull_request`. An instance GitHub cannot reach (public URL not `https`, or localhost) registers
no webhook: the branch-head poll (§9.6) finds the new commits, and pull requests trigger nothing.

**Tokens** are minted per use, never stored, never wider than the use:

| Use | Permissions | Repositories |
|---|---|---|
| a job's clone and `init` (always a new token) | `contents:read` | the stack's, plus its `module_repos` |
| the API's own git calls (§3.1), detection (§18.7) | `contents:read` | the stack's |
| post-back (§18.4) | `statuses:write`, `pull_requests:write` | the stack's |

The claim hands the job's token as `kind: token` (§7.2): an agent needs no change. GitHub ends it
after one hour, which covers the clone and `init`, its only uses. `module_repos` names the other
repositories of the **same account** that hold the stack's private modules (at most 20). A writer of a
space the connection serves can point a stack at any repository the App was granted: grant it, and
scope the connection to a space, accordingly.

**Failures.** GitHub unreachable, rate-limited or in error → `github_unavailable`: the claim is
deferred like any transient failure (§7.2), an approved apply keeps its approval. A refusal that needs
someone — `app_refused` (deleted App or key: replace the App, below), `app_not_installed`, `repository_not_granted`,
`app_missing` (no connection for the account) — fails the run with that code in `run.error`.

**Replacing an App.** An App deleted on GitHub cannot be restored, and its connection cannot be
deleted while stacks use it. An admin starts the flow again with `replace_app_id` (the connection's
`id`) in `POST /github/apps/registration`. The new App must be on the **same account**. On finish,
the existing connection row takes the new App's id, slug, key and webhook secret, and forgets the old
installation: the stacks keep working through it once the new App is installed (step 3). Audited `github_app.replaced`. Without `replace_app_id`, an
account that already has a connection gets the 409 `Already connected`.

**Webhooks.** The App's secret authenticates the deliveries for its stacks, and is the only one that
does: a repository webhook left from before the App is refused for them, so a push never triggers
twice. It opens no stack that uses another credential.

**Token fallback** (`repo_auth_kind=token`) — other Git hosts, or no right to create an App.
Reuse the stack's `repo_secret` (already used to clone) — unless it is a deploy key (`repo_auth_kind=deploy_key`, §3.1): a key is never sent to the VCS API, and such a stack gets no post-back. For post-back it must additionally carry
**`pull_requests:write` + commit `statuses:write`** (classic `repo`, or a fine-grained PAT with
those + `contents:read`). Posts appear as the token's
user. A `repo_secret` without write scope → post-back fails soft (run unaffected, logged).

### 18.3 From a pull request to its plans (`app/vcs/pull_requests.py`)

On `pull_request` (`opened`/`synchronize`/`reopened`), for the stacks the delivery authenticated:

1. **Record** the head and the stacks to plan on `pull_requests`, in the transaction that records the
   delivery id. From there on a GitHub outage or a restart only delays the plans. An event strictly
   older than the last one taken (`pull_request.updated_at`) is ignored: GitHub does not deliver in order.
   Stacks with different webhook secrets each authenticate a delivery of their own; for the same head
   they add up.
2. **End the PR's proposed runs still in flight** on those stacks (reason `pr_updated`): nobody waits for
   the previous commit's plans, and they hold the workers.
3. **Read the files the PR changes** (`GET /repos/{o}/{r}/pulls/{n}/files`, against its base, a rename
   counting under both names) and keep the stacks they concern — `touches_stack` (§3.1), as for a push.
4. **Create one `proposed` run per environment** of those stacks that tracks the PR's base branch, all in
   one transaction, with `pull_request_id`, `pr_number`, `vcs_provider='github'`, `vcs_head_sha`.

| The file list | Then |
|---|---|
| can't be had now (network, 5xx, rate limit, more than 5 s) | the scheduler plans the PR later, with the retry schedule of §7.5; after the last attempt `plan_error` is set and the status says `error` |
| is refused to every stack's credential, or there is none (deploy key) and the repository is private | every stack is planned: too many plans rather than a missing one. Logged `vcs.files_refused` when refused |
| is cut by GitHub (3000 files) | every stack is planned |

On `closed`: nothing is left to plan, and the runs in flight are ended like in step 2, with the reason
`pr_closed`. Ending is best-effort and scoped to the stacks the delivery authenticated — a PR number is
only unique within its repository: a run not claimed yet is `transition()`ed to `canceled`; one a worker
is executing gets the stop request of §4.1 (system actor, `run.cancel_requested`, a `cancel_job` for its
worker) and ends `canceled` when the worker reports.

### 18.4 Post-back (`app/vcs/` — transactional outbox)

Enqueued on the run `transition()`, and when a PR is planned, in the SAME txn (**no network I/O
there** — a rolled-back transition never posts); drained by the scheduler dispatcher (`dispatch_vcs`,
advisory-locked, in its own loop, at-least-once, retried with exponential backoff honouring GitHub's
rate-limit headers up to the attempts cap, §7.5). A `proposed` run is **plan-only and terminal at
`finished`** (never `unconfirmed`). Enqueued on `planning`, `finished`, `failed`, `canceled`, `discarded`
(intermediate states elided to avoid status churn).

A row only says *report on this commit of this PR*: the report is worked out when it is posted, from
the latest run of each environment for that commit. So every unsent row of the same commit is answered
by one post, however many runs moved, and a late retry cannot roll the status back.

- **Commit status** (Status API — works with both credentials) on the head, context `stackd/plan`:
  the first line that matches.

  | The commit's runs | State |
  |---|---|
  | the PR could not be planned (`plan_error`) | `error` |
  | the commit is no longer the PR's head, and runs were stopped | `error`, `Superseded by a newer commit` |
  | one failed | `failure`, without waiting for the others |
  | one is not finished, or stacks are still to plan | `pending` |
  | one was canceled or discarded | `error` |
  | all finished, or **no stack is concerned** | `success` |

  It is posted even when no stack is concerned, so that `stackd/plan` can be a **required check**. The
  description counts the environments per outcome (`+a ~c -d` when there is one); the link opens the
  most pressing run. It ends with `(n planned without secrets)` when secrets were withheld (§13): such a
  plan can fail, or show changes that are not real. Its state is not changed by that: nothing tells
  whether the missing secret matters, and a required check must not block for good. (The richer **Checks API** is App-only → deferred.)
- **PR comment**: one per PR, edited in place (`pull_requests.comment_id`), created again if someone
  deleted it. It always shows the current head: a table with one row per environment, failures first,
  those without change folded away, each with its counters, its error (200 characters), a note when it used
  mocks or was planned without secrets (§13; their number only, as the pull request may be public), and a link to the run. Kept under GitHub's size limit: past it, the last rows are counted only. A PR that
  concerns no stack gets no comment; one already there is brought up to date.
- **Credential**: those of the PR's stacks, a GitHub App first, until GitHub accepts one. With none to
  post with (deploy keys), nothing is posted.
- A VCS failure **never** fails a run (logged, retried up to the attempts cap, then logged at
  error level as `vcs.dead_lettered`).

### 18.5 API

- `POST /api/v1/webhooks/github` — unchanged contract, also plans pull requests (§18.3: `triggered` is 0
  when the scheduler will plan it later); also takes the
  App's `installation` event (§18.2).
- `POST /api/v1/runs/{id}/vcs/resync` (writer) — re-enqueue the report of the run's commit
  (manual recovery).

### 18.6 Invariants preserved

1. Post-back is a side-effect, never a source of truth; a VCS outage leaves the
   runs correct (mirrors §17.4).
2. Same-txn enqueue (invariant §6.3 spirit): a rolled-back transition enqueues nothing.
3. Sensitive plan values stay masked in the comment (reuse the artifact masking, §13).

### 18.7 Importing a repository's stacks (`stacks/detection.py`)

`POST /github/apps/{id}/detect` reads one branch (shallow clone, nothing executed, removed at once,
bounded like input discovery §20.3 plus `STACKD_DETECTION_MAX_TF_FILES`, default 10 000) and
**proposes**. A person reviews; `POST …/import` then creates what they kept, in **one transaction**,
through the same code and permissions as the ordinary endpoints. No run starts.

- **Stack**: a folder whose `.tf` files declare a `backend` block. Name: its path, without leading
  folders such as `src/` or `infra/`; made unique in the space. A folder a stack of the space already
  covers is reported as `existing_stack`.
- **Environments**: one per backend file (`*.config`, `*.tfbackend`) under the folder, paired with the
  tfvars files whose path says the same thing once the words that only say what a file is are dropped:
  `prod.ew1.config` + `prod.ew1.tfvars`, `backend/prod.config` + `vars/prod.tfvars`,
  `environments/prod/backend.config` + `…/vars.tfvars`. Example files are ignored, and so are the files
  the tool loads by itself.
- **No backend file**: a complete backend block is one state, hence one environment. A partial block,
  or one state for several tfvars files, proposes none and says why: two environments on one state
  would destroy each other's resources.
- **Tier**: suggested when the name points to exactly one tier of the catalog, else left empty. An
  environment without a tier is never created: the tier decides who may apply.
- **Tool and version**: the nearest `.opentofu-version`, `.terraform-version` or `.tool-versions`, then
  the lock file's registry, then `required_version`; otherwise OpenTofu, with a warning.
- **`trigger_paths`**: the local modules outside the folder, followed through each other.
  **`module_repos`**: the modules hosted in the same account; one the App was not granted is left out
  and named in a warning.

Imported environments keep their backend (`managed_state=false`, §11.3) with `autodeploy` off. The
repository URL and `github_app` are set by the server, never read from the item. At most 100 stacks
per request.

## 19. Drift detection (post-MVP)

> Status: **shipped** (Phase B). Detects when real infrastructure diverged from the last applied
> state, via a periodic **read-only** `-refresh-only` plan. **Never auto-remediated** — drift is
> surfaced (env badge + inbox), the operator decides. Reuses the `proposed` run machinery; no new
> job type.

### 19.1 Model

`environments` (add): `drift_status text default 'unknown'` (`unknown | in_sync | drifted | error`),
`last_drift_checked_at timestamptz?`, `drift_run_id uuid?` (the proposed run that last detected
drift), `drift_check_enabled bool default true`. `runs` (add): `is_drift bool default false`.
Config: `STACKD_DRIFT_INTERVAL_SECONDS = 21600` (6h) — per-env minimum spacing. New trigger source
`TriggeredBy.schedule`; new inbox kind `drift_detected`.

### 19.2 Scheduler task (`detect_drift`, advisory-locked like the others, §7.5)

On the 10s loop, gated on `last_drift_checked_at + interval`: for each `drift_check_enabled`,
unlocked env with **no active run** and no drift run still `queued` (one no worker claims — no
compatible worker, say — is not joined by another every interval), bump `last_drift_checked_at` (so a no-op env isn't retried
every tick) and — if the env has an applied commit (the last full apply — never a targeted one, §3.5) — enqueue a read-only `proposed` run pinned to
that commit (`is_drift=true`, `triggered_by=schedule`). An env with nothing applied stays `unknown`.

### 19.3 Worker & claim

No new job type: the `proposed` plan runs with **`-refresh-only`** (true drift = state vs reality,
not state vs code), signalled by `refresh_only` in the claim payload — with the environment's repo var files (§3.4) like any plan. Unlike a pull request's
proposed run, a drift run gets the environment's secrets (§13): it plans the last applied commit,
reviewed code that already ran with them, and refreshing needs them as much as applying did. To
keep drift behind user work, the claim order-by (§7.2) sorts `is_drift` ascending — a queued user run is always claimed
before a background drift run.

### 19.4 Outcome (applied in the run's `transition()` txn)

On the drift run completing: changes → `drifted` (set `drift_run_id`, audit `environment.drift_detected`
+ fan out `drift_detected` to the same eligible approvers as `approval_request` (§17.1: `can_apply`
with effective space membership), **once** per edge into drift — debounced while it
stays drifted); no changes → `in_sync`; the plan itself failing → `error`. A successful **apply**
on the env reconciles state with reality → back to `in_sync`, `drift_run_id` cleared
(`environment.drift_cleared`) — except a **targeted** apply (`plan_options.targets`, §3.5): it
reconciled only its targets, so the drift status is left as it is (also on the after_apply-failure
path, §8.3). A replace-only apply clears it like any apply.

### 19.5 API / front

`drift_check_enabled` is settable on env create/update; the env out carries `drift_status` +
`last_drift_checked_at` + `drift_run_id`. Front: a neutral drift chip (glyph + label, never colour
alone — DESIGN §7) on the env page (linking the drift run's plan) and in the overview matrix, a
"Drift" group in the overview's attention zone, and a "Drift checks" filter in an env's run history.

### 19.6 Invariants preserved

1. Drift runs are **read-only** and **never auto-applied**.
2. One active run per env unchanged (§3.5) — a drift run is skipped when a run is already active
   or a drift run is still queued, and yields to user runs at claim time.
3. The env status change rides the run `transition()` txn — a rolled-back completion changes
   nothing; the notification is same-txn (§17.4).

### 19.7 Out-of-band state changes (unmanaged state)

> Status: **shipped**. With `managed_state=false` (§11.3) the state lives in the repo's own backend,
> and anyone holding its credentials — an operator falling back to `tofu apply` by hand, another
> tool — can write it between two Stackd runs. Stackd would keep presenting its last applied commit
> (§9.6), outputs (§9.1) and cascades (§9.2) as current while the infrastructure moved. Stackd
> cannot prevent such a write; it makes it **visible**. Never auto-remediated, never a trigger.

**Signal: the state's `serial` and `lineage`.** Every state write bumps `serial`; a new state (a
re-created or replaced one, another backend key) has another `lineage`. Stackd records per
environment the last pair it observed — its **baseline** — and compares each observation with it.
Nothing else of the state ever reaches the API: it holds secrets (sensitive outputs, attributes).

**Model** (`environments`, add): `state_serial int?`, `state_lineage text?` (the baseline; no
baseline while `state_lineage` is null), `state_observed_at timestamptz?` (last observation),
`out_of_band_detected_at timestamptz?` (set = flagged), `out_of_band_run_id uuid?` (the run whose
observation last saw a change), `out_of_band_expected_serial int?`, `out_of_band_expected_lineage
text?` (the baseline when the change was first seen), `out_of_band_observed_serial int?`,
`out_of_band_observed_lineage text?` (the latest differing observation).

**Observation (agent).** The claim sets `observe_state` (§7.2) for the jobs of an unmanaged-state
env that run **reviewed code** and already hold the credentials that read the state: a
`tracked`/`destroy` plan, a drift plan (§19.3), a bulk plan's run (§24), an apply, a mutating command (§4.3). Never a pull
request's proposed run — its unreviewed code may point the backend elsewhere (a false alarm, or a
way to raise one) — nor a read-only command. The agent runs `<tool> state pull` with the job's
backend settings and credentials, its output **captured in memory only** — never written to disk
(the checkout or elsewhere), never logged nor streamed to the run's log — parses it and keeps two
fields, sent in a `state_observed` event (§7.3):

- a **check** (`baseline: false`), right after `init`: the state as the job finds it — before the
  plan, before the apply (a write since the plan job), before a mutating command;
- a **baseline** (`baseline: true`), in an apply or a mutating command job, right after the apply /
  command ran, whatever its exit (a failed or stopped apply may have written part of the state):
  the state as Stackd left it.

An empty output — no state yet, a first deploy — reports `serial` and `lineage` as null. **Best
effort**: a failed read (non-zero exit, output not a state document, past its 2 min budget) or a
refused report is a warning — in the agent's log and as one line in the run's log, never the tool's
output — and the job goes on. Detection never fails nor moves a run (`transition()` untouched).

**Comparison (API, in the event's transaction, the env row locked).** `obs` = the reported pair,
`base` = (`state_serial`, `state_lineage`):

- **check** — no baseline: `obs` becomes it (a new env, or one adopted from hand-run Terraform;
  an empty state records nothing). `obs = base`: nothing. Otherwise **out-of-band change** — any
  difference, a lower serial or a state gone empty included, since Stackd wrote none of it: the
  baseline becomes `obs`, `out_of_band_observed_*` = `obs`, `out_of_band_run_id` = the run; on the
  edge into the flag only (not flagged yet): `out_of_band_detected_at` = now,
  `out_of_band_expected_*` = `base`, audit `environment.out_of_band_change_detected` (actor
  `system`) and the in-app `out_of_band_change` notification to the env's eligible approvers (the
  drift audience, §19.4) — debounced while it stays flagged, like drift, and never sent to an
  approver who still has an **unread** `out_of_band_change` for this environment (a flag cleared and
  raised again before they read the first does not stack a second one). A system observation, not a
  human mutation: an `audit_event`, no `run_event` (those record transitions, §3.6).
- **baseline** — `obs` becomes the baseline (`obs = base`: the job wrote nothing). It never raises
  nor clears the flag by itself.

**Clearing.** The flag clears:

1. when a **full apply finishes** (`applying → finished`, or the after_apply-failure path of §8.3 —
   a `tracked`/`destroy` apply, not targeted, §3.5), in that transaction: its plan was computed on
   the changed state and reviewed, and tofu refuses a saved plan whose state moved since (§7.3) — the
   environment is Stackd's again. Audit `environment.out_of_band_change_cleared`, actor `system`,
   `reason: applied`. A targeted apply or a mutating command only moves the baseline (as drift,
   §19.4: they reconcile part of the env at most);
2. when a human **acknowledges** it: `POST /api/v1/environments/{id}/out-of-band-change/acknowledge`
   — `can_apply(user, env)` (§2.4: the people who could clear it by applying), 409 when nothing is
   flagged — clears the `out_of_band_*` fields (the baseline already is the observed state). Audit
   `environment.out_of_band_change_cleared`, the user as actor, `reason: acknowledged`.

An empty plan does **not** clear it: a plan writes no state and captures no outputs (§9.1), so the
env's recorded outputs — what cascades propagate — may predate the change; only an apply, which
re-captures them, or a human who checked, says the env is consistent again.

**Reset.** A PATCH changing `managed_state`, `backend_config` or `backend_config_file` points the env
at another state: the baseline and the flag are cleared (part of its `environment.updated` audit),
and the next observation adopts the new state.

**Managed state: not observed.** Every write goes through the API's state backend (§11.2) and is a
`state_version` linked to its run; the only run-less write is an admin's import session (§11.4),
itself audited. The claim never sets `observe_state` there.

**API / front.** The env out carries `state_serial`, `state_lineage`, `state_observed_at` and
`out_of_band_change` (`{detected_at, run_id, expected_serial, expected_lineage, observed_serial,
observed_lineage}`, null when not flagged). Front: a neutral `⇄ CHANGED OUTSIDE` chip (glyph +
label, never colour alone — DESIGN §3.6) in the env cell and the env header, which also says
expected vs observed serial, links the detecting run and offers *Acknowledge* (can_apply).

**Limits.** Best effort, not a guarantee: several outside writes between two observations show as
one change; a write made while a Stackd job that writes the state runs (between its check and its
baseline) — or right after a check that failed — is absorbed into the baseline; a commit that
changes the backend block (another `key`) reads as a new lineage: acknowledge it.

---

## 20. Observability & API guardrails (post-MVP, Phase H)

### 20.1 Metrics — `GET /metrics` (Prometheus)
Unauthenticated scrape endpoint (restrict at the network layer — it exposes only bounded counts,
**never** secrets or tfvars). `prometheus-client`. Cardinality is bounded: labels are `state`,
`phase`, `result`, `pool`, `outcome`, `task` and `outbox` only, never a run id.

**Several API processes** (`WEB_CONCURRENCY`): a scrape answers for every process of the container —
`prometheus_client`'s multiprocess mode, on when `PROMETHEUS_MULTIPROC_DIR` is set (the API image sets
it). Sum the counters and histograms across **replicas** only, never per process. The gauges are read
from the shared database: every replica reports the same value, so don't sum them.

- `stackd_runs_total{state}`, `stackd_queue_depth`, `stackd_workers_online` — gauges refreshed from
  the DB at scrape time (cheap aggregate queries). The non-terminal states are counted at every scrape
  (`ix_runs_non_terminal_state`, §3.5); the terminal ones (`finished`, `failed`, `discarded`,
  `canceled` — most of the table) at most every 5 minutes per API process, cached in between.
- `stackd_claim_latency_seconds` — histogram, observed in `claim_one`: how long the run waited
  claimable — now − `confirmed_at` for an apply claim (the plan and the human wait before it are not
  queue time), now − `created_at` for a plan or command claim.
- `stackd_run_duration_seconds{phase}` — histogram, observed at the terminal `transition()` (claim →
  terminal); `phase` = `apply` if the run was confirmed, else `plan`.
- `stackd_webhook_total{result}` — counter (`accepted`/`rejected`/`no_match`/`duplicate`) in the webhook
  handler.
- `stackd_worker_launches_total{pool,outcome}` — counter of on-demand launches (§7.6): `launched`,
  `registered`, `done`, `failed_wakeup_unanswered`, `failed_worker_never_registered`,
  `failed_launcher`; `pool` is the pool's name (admin-defined, bounded).
- `stackd_worker_launch_seconds` — histogram, observed at a launch-token registration: from the
  launch's motivating run becoming claimable to its worker registering (§7.6).
- `stackd_scheduler_task_failures_total{task}` — counter of periodic task runs that raised or overran
  their time budget (§7.5).
- `stackd_outbox_dead_letters_total{outbox}` — counter of outbox rows abandoned after their last
  delivery attempt (§7.5).

### 20.2 Tracing (OpenTelemetry, OTLP)
`setup_tracing(app)` wires FastAPI + SQLAlchemy instrumentation and a `BatchSpanProcessor` →
`OTLPSpanExporter` **only when `STACKD_OTLP_ENDPOINT` is set**; a complete no-op otherwise (the OTel
stack is imported lazily). Spans are those of the two instrumentations — every HTTP request (the
worker API's claim and events included) and its SQL queries, service name `stackd-api`; no custom
span is emitted.

### 20.3 Guardrails

- **Rate limiting** (`app/ratelimit.py`): an in-process token bucket per (limiter, client IP),
  per-replica (no Redis in the MVP), shared across the replica's uvicorn processes: each process
  holds 1/`WEB_CONCURRENCY` of the rate and burst, so a replica allows about the configured limit,
  not N times it (a client pinned to one process gets its share — stricter, never looser). The buckets live in an LRU hard-capped at 10 000 keys under a
  lock (the least recently used bucket is evicted at the cap), so memory stays bounded. Applied to `auth/google/callback` + `auth/refresh` (one shared
  bucket, 30/min, burst 15), `webhooks/github` (120/min, burst 40), `discover-inputs` + `github/apps/{id}/detect` (one shared
  bucket, 10/min, burst 5), and `worker-pools/{id}/wakeup-probe` (10/min, burst 5). 429
  problem+json when empty. `/me` is intentionally unthrottled (the UI polls it). Dev login is not
  throttled (dev-only, dropped in prod).
- **Discovery clone caps**: the input-discovery clone is already `--depth 1 --single-branch` +
  30 s-bounded; Phase H adds a post-clone **size budget** (`STACKD_DISCOVERY_MAX_REPO_MB`, default
  200 → 413) and a **`.tf` file cap** (`STACKD_DISCOVERY_MAX_TF_FILES`, default 500 → 413).

### Invariants
`/metrics` and traces never include secret values or tfvars; metrics are cardinality-bounded (the
labels of §20.1, never a run id).

---

## 21. Environment rollouts — declare once, apply the graph (post-MVP)

> **Status:** delivery in three lots (PLAN Phase 7): (1) the cascade gaps of §9.2 (multi-parent
> gating, stop on failure) — **done**; (2) the multi-stack declaration (§21.2) — **done**; (3) the
> rollout itself (§21.3–§21.8) — **done**. Rollout expiry is evaluated when the rollout moves (an
> event, an approval) and by a periodic task (§7.5) within a scheduler tick.

**Need.** Standing up a new environment or a new region today means creating one environment per
stack, re-creating its dependency edges, then planning and confirming every environment by hand, in
the right order. The goal: **declare the new environment once** (from an existing one), then **apply
the whole dependency graph with a single approval**, without weakening any guard.

**Non-goals.** No region dimension in the model (§9.5: the region stays configuration, carried by
labels and variable sets); no synchronisation of an environment matrix over time (the PLAN Phase 7
"environment matrix" track stays open); no destroy rollout; no cross-space rollout.

### 21.1 Concepts

- **Environment clone** (§21.2): a one-shot creation, in N stacks of a space, of an environment named
  `name`, modelled on the environment named `reference_name` of each stack — settings, governance and
  dependency edges included. Nothing links the clones to their reference afterwards.
- **Rollout** (§21.3): an ordered, approved plan → apply of a set of environments (its *members*)
  along their dependency edges. A rollout is created, then **approved once** by an approver; from then
  on each member is planned when its upstream members are done, and **auto-confirmed** when its plan
  passes the rollout gate (§21.5). Anything else pauses the member for an ordinary human confirmation.

### 21.2 Declaring: environment clone

```
POST /api/v1/spaces/{space_id}/environment-clones
{
  "reference_name": "prod",              # the env each target stack already has
  "name": "prod-euw3",                   # the new env, same name in every stack
  "stack_ids": [...]?,                   # default: every stack of the space with a `reference_name` env
  "overrides": {                         # optional; applied on top of the reference's settings.
                                         # Each key may be omitted, never `null` (→ 422)
    "tier"?, "branch"?, "labels"?,       # labels: merged onto the reference's (override wins per key);
                                         # they also route the env's runs to workers (§7.2, §9.5 C)
    "autodeploy"?, "protected"?, "require_second_pair_of_eyes"?, "drift_check_enabled"?
  },
  "copy_cloud_integration": false,       # true requires the instance admin role (§10)
  "dry_run": false                       # true: validate and compute everything, then roll back —
                                         # the response is the preview (DESIGN §5.11); no row and
                                         # no audit event persists
}
```

All or nothing, in **one transaction**. Permission: `writer` in the space — the effective role,
§2.4 (what creating environments takes), plus the **instance** `admin` role when
`copy_cloud_integration` is true (as `PUT …/cloud-integration`), and `writer` on the space of every
shared upstream an edge is re-created from (as creating that edge by hand, §3.8) — else 403. Validation first: a target stack
without a `reference_name` env, or already holding a `name` env → **422** listing the stacks; the tier
must exist (§2.4); `name` follows the environment naming rules; an override sent as `null` → **422**
(every overridable setting is required on an environment). Integrity conflicts at write time are
named for what they are: `name` created concurrently in a target stack → **409**; the override tier
deleted between the check and the insert → **422** `Unknown tier`; any other concurrent change → **409**
`Conflicting change`. In every case nothing is created.

What each new environment gets from its stack's reference environment:

| Item | Copied? |
|---|---|
| tier, branch, `protected`, `require_second_pair_of_eyes`, `autodeploy`, `managed_state`, `drift_check_enabled`, labels, position | yes (then `overrides`) |
| repo var files (`var_files`, §3.4) | yes, as they are — same stack, same repo, like the env-level variables below; Stackd's variables (label sets included) still win over them. A per-env file (`prod.tfvars`) is the reference's: point the new env at its own afterwards |
| `allow_mock_apply`, `allow_fallback_apply` | **no** — always `false` on a new env (§9.3, §15.5) |
| unmanaged-state backend settings (`backend_config_file`, `backend_config`) | **never**: they would point the new env at the reference's state. A reference with `managed_state=false` → **422** (clone a managed-state env, or create that env by hand) |
| env-level variables | non-sensitive ones: yes, same value; external secret references (§15): yes, the **reference** (not a value) — its static fallback is a literal secret: not copied, the mode reset to `error`, listed in `to_configure`; literal **sensitive** values: **no** — listed in the response as `missing_secrets` (the region's secrets usually differ; a secret is never duplicated silently). Except when it **shadows a label set** (below) |
| explicit variable-set attachments to the env | yes, same priority — except when it **shadows a label set** (below). Tier attachments and label selectors (§3.4) apply by themselves — the recommended place for region values, e.g. a set selecting `region=eu-west-3` |
| **platform hooks** scoped to the env (§8.1) | **yes, always** — a new env never starts with less governance than its model |
| outbound notification targets scoped to the env (§7.5, §12) | yes |
| cloud integration (§10) | only with `copy_cloud_integration` (admin), named `profiles` and `state_profile` included (§10.6); otherwise listed as `to_configure`. Role ARNs often differ per region or account |
| dependency edges (§3.8) | see below |

**Label sets win over the model's region (shadowing).** A set attached by selector sits at the
weakest resolution layer (§3.4 layer 1), below explicit env attachments (layer 4) and env variables
(layer 6). A clone whose labels select a set the reference is not selected by (recipe C, §9.5:
`region=eu-west-3` → `region-euw3`) would otherwise keep the model's value for every key that set
provides — the new env would plan creates in the old region. So an env-level variable whose
(kind, name) a **newly selected** label set provides, or an explicit attachment of a set providing
any such key, is **not copied**; each is listed in `not_copied`
(`{stack, environment, item: "variable" | "variable_set", name, reason: "shadows_label_set", keys,
label_sets}`). A set selected by both the reference's and the clone's labels is not "new": an env
value overriding it in the model keeps doing so in the clone. The shadowing that tier attachments,
stack attachments and stack variables already exert is not changed (they are not copied).

**Autodeploy is never on while something is left to fill.** A secret not copied leaves the env-level
input unset, and resolution then falls back to a lower layer holding the same name (a stack variable,
a set) — e.g. the dev `db_password`. A new env with `missing_secrets` or `to_configure` entries is
therefore created with `autodeploy=false` whatever the reference or the overrides say
(`autodeploy_off_reason: "left_to_fill"`; `"protected"` when §3.2 forced it); it is turned on by hand
once filled. Each `missing_secrets` entry carries `falls_back_to`: the provenance (`stack`, `set:<name>`)
of the value the input would resolve to meanwhile, or `null` when nothing provides it.

**Dependency edges.** Let *C* be the set of reference environments being cloned. For each edge of the
reference graph, with its `trigger_policy` and its `output_references` (mocks included):

- both ends in *C* → the edge is re-created between the two **new** environments;
- the upstream **outside** *C* (a shared, non-cloned environment — e.g. a global DNS env) → the new
  environment depends on **that same** upstream;
- the downstream outside *C* → **not** copied: an existing environment never starts depending on the
  new one by side effect.
The resulting edges mirror an acyclic subgraph plus edges from existing envs: no cycle can appear (the
§3.8 DFS still runs). Each edge of the response carries `upstream_kind`: `cloned` (both ends new),
`shared` (a genuinely shared env: its stack has no `reference_name` env, or it lives in another
space), or `reference_of_uncloned_stack` — the upstream **is** a `reference_name` env of a stack of
the space left out of an explicit `stack_ids`. The latter is wired like a shared upstream (nothing else
exists to wire it to) but usually is not what was meant: the new region's `app` would read the **old**
region's `network` outputs. It is therefore also listed in `warnings`.

**Warnings** (preview and response, `warnings: [{stack, environment, kind, …}]`; they never block —
the user decides in the review step, DESIGN §5.11):

- `reference_upstream` (`upstream`: `stack/env`, `upstream_env_id`): an edge of kind
  `reference_of_uncloned_stack` (above). Clone that stack too, or re-wire the edge afterwards.
- `tier_changed` (`reference_tier`, `tier`, `secret_references`, `variable_sets`, `cloud_integration`):
  a `tier` override moves the clone to another tier than its reference's (e.g. `prod` → `dev`). The
  clone still carries what was set up for the reference's tier — its external secret references
  (e.g. prod's vault paths), its explicit set attachments, its platform hooks and, when copied, its
  cloud integration — now under a tier with other gates and other users allowed to apply (§2.4).
  Each is named so the user checks it belongs in the new tier. Tier attachments re-select by
  themselves (§3.4) and are not listed.

Audit, same transaction: `environment.created` per environment (context `cloned_from`, `autodeploy`,
`autodeploy_off_reason`), the existing actions for each copied item, each with `cloned_from` (the id
of the item copied, or of the reference env for an attachment or a cloud integration):
`variable.created` (every copied env-level variable, secret references included — `scope: "env"`),
`variable_set.attached`, `hook.created`, `notification_target.created`, `cloud_integration.created`,
`dependency.created` (`via: "clone"`, `upstream_kind`); and one `environment.cloned` summary
(context: reference name, new name, stacks, `missing_secrets`, `not_copied`, `warnings`). Response: the
created environments (`id`, `stack_id`, `stack_name`, `name`, `tier`, `autodeploy`,
`autodeploy_off_reason`, `label_sets`: the sets its labels select, `{name, new}` — `new` when the
reference is not selected by it), the edges (`upstream_env_id`, `downstream_env_id`, `upstream_kind`),
`missing_secrets`, `to_configure`, `not_copied`, `warnings`.

### 21.3 Model

```sql
env_rollouts (
  id uuid PK, space_id FK spaces ON DELETE RESTRICT,
  name text,                             -- display name: the env_name rolled out, the single name
                                         --   of the explicit members, or "<n> environments"
  state enum('awaiting_approval','running','paused','succeeded','failed','canceled'),
  created_by_user_id FK users,
  approved_by_user_id FK users nullable, approved_at timestamptz nullable,
  approval_expires_at timestamptz nullable,
  pause_reason text nullable,            -- needs_confirmation | approval_expired |
                                         --   approver_lost_rights | member_changed_since_approval
  created_at, updated_at, finished_at nullable
)

env_rollout_members (
  rollout_id FK env_rollouts ON DELETE CASCADE,
  environment_id FK environments ON DELETE CASCADE,  -- see "Deleting a member" below
  level int,                             -- topological level within the members (Kahn), 0 = roots
  status enum('pending','planning','needs_confirmation','applying','done','failed','skipped','canceled'),
  run_id FK runs ON DELETE SET NULL nullable,  -- the member's current run
  active bool,                           -- true while the rollout is not terminal
  approved_tier text nullable,           -- what the last approval saw of the environment (§21.5):
  approved_protected bool nullable,      --   its tier, `protected`, and whether four-eyes applied
  approved_four_eyes bool nullable,      --   to it (§2.4) — set by every approval
  PRIMARY KEY (rollout_id, environment_id)
)

-- One active rollout per environment.
CREATE UNIQUE INDEX one_active_rollout_per_env ON env_rollout_members (environment_id) WHERE active;
```

`runs` gains `rollout_id uuid FK nullable` (`ON DELETE SET NULL`), and `triggered_by` gains the value
`rollout` (§3.5). `trigger_user_id` of a rollout run is the rollout's **creator**, so four-eyes (§2.4)
keeps its meaning on every member run. Rollout runs carry no `run_group_id` (§9.2).

**Deleting a member.** An environment that is a member of an **active** rollout is not deleted: the
environment (or stack) deletion answers **409 `Active rollout`** (problem+json carrying `rollout_id`)
— the rollout would otherwise lose a member, and its downstream members an upstream, silently;
cancel the rollout or let it end first. The check runs under the deletion's `FOR UPDATE` on the
environment rows (§3.2): a rollout created meanwhile either commits first and is seen, or fails on
the foreign key. A **finished** rollout's member row goes with its environment (`ON DELETE
CASCADE`): the rollout's history then lists the remaining members.

Like a run's, a rollout's state changes through **one function**, `advance_rollout(session, rollout,
…)` (and its `_set_state`), called in the same transaction as the event that moves it (the approval,
a member run's `transition()`, a retry, a cancel, the expiry task of §7.5); never an `UPDATE
env_rollouts SET state = …` anywhere else. Every such transaction first **locks the rollout's row**
(`SELECT … FOR UPDATE`) and re-reads its members: two member events at once (two parents of the same
member finishing, an apply and a cancel) are serialized, and the second sees what the first
committed.

**Lock order.** The rollout's row is always locked **before** a member run's row: `transition()` on
a run with a `rollout_id` takes the rollout's lock first (a worker event, a human confirm or discard,
worker-lost), as the approve, cancel and retry endpoints do (the rollout, then its runs), and the
gate locks the rollout before it judges anything (§21.5). A worker claim — which already holds its
environment's row (§7.2) — takes the rollout's lock with `NOWAIT`: on a rollout busy right now it
claims nothing and the worker polls again, and a lock it cannot get, a deadlock or a serialization
failure never surfaces as a 500 from the claim.

**`running` and `paused`.** A started rollout is `running` while nothing waits; it is `paused` while
something waits, with **one** `pause_reason` — the most severe of, in order:

- `approval_expired`, `approver_lost_rights`, `member_changed_since_approval` — the **gate is
  closed**: no member is started and none is confirmed under the approval; runs already planning or
  applying finish (an apply is never cut short), a plan stopping at `unconfirmed`. Only a
  re-approval (§21.6) reopens it — `approver_lost_rights` and `member_changed_since_approval` are
  kept until then even once their cause is gone (a right granted back, a flag reverted);
- `needs_confirmation` — a member's plan waits on a human; the gate stays **open**: the other
  branches go on (members start, creates-only plans are confirmed under the approval).
`paused → running` (nothing waits any more: the last waiting plan was confirmed or discarded, or a
re-approval reopened the gate with nothing else waiting) is audited `rollout.resumed` by the system,
context `{from, previous_reason}`; the human action behind it is audited on its own (`run.confirmed`,
`run.discarded`, `rollout.approved`). A change of reason while paused is audited `rollout.paused`
again, with the new and the previous reason, and notified (`rollout_paused`, §21.7).

### 21.4 Lifecycle

```
create ──▶ awaiting_approval ──approve──▶ running ⇄ paused ──▶ succeeded | failed
                 │                          │    ▲                              │
                 │                          │    └──────────── retry ───────────┘
                 └──────── cancel ──────────┴──▶ canceled
```

1. **Create** — `POST /api/v1/rollouts {space_id?, env_name | environment_ids}` (`writer`;
   `space_id` defaults to the bootstrap space, as for any create, §3.0). Members:
   the environments named `env_name` in the space (typically the output of a clone), or the explicit
   list (same space). Levels are computed from the edges **between members**; an upstream outside the
   members must already have outputs (or a mock) — the preview says which members will plan on mocks,
   and therefore pause (§21.5). 409 if a member already belongs to an active rollout. Audited
   `rollout.created`. The response is the **preview**: members by level, their tiers, the edges, and
   the members already known to pause (they will plan on a mock, or lack a secret); whether a plan
   changes or destroys something is only known once it is made.
2. **Approve** — `POST /api/v1/rollouts/{id}/approve` (§21.6). The rollout moves to `running` and its
   level-0 members are planned.
3. **Plan of a member** — a `tracked` run, `triggered_by=rollout`, `rollout_id` set, audited
   `run.triggered` by the system (context `via: rollout`, `rollout_id`, `environment_id`, `commit`).
   It plans the head of the member's branch — or, once the rollout has **pinned** a commit for that
   stack and branch (§21.6), exactly that commit (`commit_sha` set at trigger; a worker checking out
   anything else fails it, `commit_mismatch`, §7.3). Queued like any run: one active run per
   environment still holds (§3.5). A member is started only while the gate is open (§21.3): the
   approval must still cover it (approval valid, the approver's right, the member unchanged since
   the approval — §21.5); otherwise nothing starts and the rollout pauses with that reason.
4. **Outcome of a member's plan** (in the run's `transition()` transaction):
   - empty diff → `finished`; the member is `done` (its existing outputs feed its downstream);
   - the plan passes the **rollout gate** (§21.5) → `planning|checking → confirmed` by the system,
     on the approval (§21.6) — the same transition as an autodeploy (§4.2), with the gate as its
     condition; the member is `applying` once claimed;
   - otherwise → the run stops at `unconfirmed` like any plan; the member is `needs_confirmation`
     and the rollout `paused` — `needs_confirmation` when the plan itself needs a human (the other
     branches go on), or the gate-closing reason when only the approval failed to cover it. A human
     confirms (ordinary `can_apply` + four-eyes) or discards the run.
5. **Apply finished** → the member is `done`, its outputs captured (§9.1). Each downstream member
   whose **every** upstream member is `done` is then planned — multi-parent gating.
6. **Failure** — a member run `failed`, `discarded` or `canceled` → the member is `failed` and every
   member reachable from it is `skipped`; independent branches continue. When nothing is left to
   run: `succeeded` if every member is `done`, else `failed` (the members say which part failed).
7. **Retry** — `POST /api/v1/rollouts/{id}/retry` (`writer`) on a `failed` rollout: its failed members
   go back to `pending` and their skipped descendants too; it runs again only under a valid approval
   that still covers them (§21.6), otherwise it waits in `paused` (`approval_expired`, …). A retried
   member plans the commit the rollout pinned (§21.6). Audited `rollout.retried`.
8. **Cancel** — `POST /api/v1/rollouts/{id}/cancel` (`writer`): no new member run starts; the
   members' `queued`, `unconfirmed` and `confirmed`-but-unclaimed runs are canceled through
   `transition()` (§4.1); a run a worker is executing finishes on its own (§4.1) but triggers
   nothing — neither in the rollout nor through the generic cascade; one stopping at `unconfirmed`
   is never confirmed under the approval (a human may still confirm or discard it). Audited
   `rollout.canceled`.
9. **Approval expiry** — evaluated whenever the rollout moves, and by a periodic task (§7.5) that
   advances every started rollout whose approval has expired: it pauses (`approval_expired`) within
   a scheduler tick, not only at its next event.

**The generic cascade.** A rollout run never triggers the generic cascade (§9.2), the rollout being
active or not — even a member run finishing after a cancel. A member of an active rollout gets no
cascade run from an upstream outside the rollout: the rollout plans it in its turn (fresh outputs
at claim); a member that already planned is reported (`rollout_upstream_changed`, §21.7) instead.
A member's downstreams outside the rollout are not triggered by its apply: they show as stale
(§9.6) — include them in the rollout, or trigger them.

### 21.5 The rollout gate (auto-confirmation)

A member's plan is confirmed by the system **only if all** of the following hold; otherwise it
stops at `unconfirmed` for a human. The gate first **locks the rollout** (§21.3), so a cancel or a
re-approval committed meanwhile is seen.

- the rollout is started (`running` or `paused`), its gate open (no gate-closing `pause_reason`,
  §21.3) and its approval valid: `now < approval_expires_at`; the run is the member's current run;
- the plan **only creates**: `plan_summary.add > 0` and **every other counter is 0** — `change`,
  `destroy` (a replacement counts as a destroy), `import` (adopting existing resources is a human
  decision), `forget` (a resource dropped from the state), and any counter a newer tool reports
  (Terraform's `action_invocation`: an action is no creation). Fail closed: a summary **missing**
  one of `add`, `change`, `destroy`, `import`, `forget` (an older agent), or holding a counter that
  is no integer, fails the gate (§3.5, §7.3);
- the run is `tracked` (never `destroy`), `used_mocks = false` (§9.3), `used_secret_fallback =
  false` (§15.5), and has **no `warn` or `fail` check** (§8.3);
- the environment **has never been applied**: no stored state version (§11), no run of it that
  ever reached `applying` (or a command run that reached `running`, §4.3), and a managed state
  (with `managed_state=false` nobody can tell: fail closed). A member with existing infrastructure
  always stops for a human: the approval stands up new environments, it does not change live ones;
- the plan is on the **commit the rollout pinned** for the member's stack and branch (§21.6): the
  run's `commit_sha` is a full SHA, equal to that of the rollout's first member run of that stack
  and branch that knew its commit;
- the approval still **covers** the member at that moment (otherwise the rollout pauses with the
  reason, closing the gate):
  - the approver still passes `can_apply(approver, env)` (§2.4: role and tier; a revoked right or a
    removed membership is not inherited by the rollout — a non-admin approver without a membership
    in the space fails, never falling back to their instance defaults) → else `approver_lost_rights`;
  - the environment's tier, `protected` and four-eyes requirement (§2.4: the tier's flag — a missing
    tier row requiring it —, `protected`, `require_second_pair_of_eyes`) are **those the approval
    recorded** (§21.3), and four-eyes, if it applies, holds between the approver and the creator →
    else `member_changed_since_approval`. A writer who protects a member, or moves it to another
    tier, after a self-approval does not get its plans applied on that approval.

A member plan that fails the gate is **never** confirmed by the environment's own `autodeploy`
either: it stops at `unconfirmed`.

**`protected` environments.** `protected` forbids *autodeploy* — applying with nobody having
decided (§2.4, §3.2, §13). A rollout's approval is a named decision, for that environment, under
four-eyes (§21.6): it **counts as the confirmation** of a protected member's plan when, and only
when, the plan only creates, in an environment never applied, on the pinned commit, and the
environment is still what the approver saw. Anything else — a plan that changes, destroys, imports,
forgets or warns; an environment with infrastructure — stops for a human, as on any protected env.

The auto-confirmation goes through `transition(run, confirmed, actor=system, …)` with
`confirmed_by_user_id = approved_by_user_id`, audited `run.confirmed` with context
`{via: "rollout", rollout_id, approved_by, approved_by_email}` — the apply's "who" (§6.2) is the
approver, who never saw this very plan: `GET /api/v1/runs/{id}` says `confirmed_via: "rollout"`,
and the run page, the audit page and the CSV export (its `context` column, §6.4) all show the
confirmation as **made under the rollout approval of** the approver, never as a plain confirm. The
apply claim re-checks the mock and secret-fallback gates as for any run (§4.2).

### 21.6 Approval

`POST /api/v1/rollouts/{id}/approve` on `awaiting_approval`, or — a **re-approval** — on a started
rollout whose gate is closed (`approval_expired`, `approver_lost_rights`,
`member_changed_since_approval`) or whose approval has expired (the response's `approvable`, §21.7);
409 otherwise:

- the caller passes `can_apply(caller, env)` for **every** member (all or nothing: **403** listing
  the environments it may not apply);
- **four-eyes**: if any member's tier requires it (a missing tier row counts as requiring it), or
  any member is `protected` or sets `require_second_pair_of_eyes`, the approver ≠ the rollout's
  creator — **403** otherwise, whatever the state (a re-approval included) — the same rule a confirm
  applies to a run's triggerer (§2.4), which also applies to a member run's human confirmation
  (`triggered_by=rollout`, triggerer = the creator), and which the gate re-checks at each
  auto-confirmation (§21.5);
- records, per member, what it saw: `approved_tier`, `approved_protected`, `approved_four_eyes`
  (§21.3);
- sets `approved_by_user_id`, `approved_at`, `approval_expires_at = now +
  stackd_rollout_approval_ttl_seconds` (default 24 h): an approval does not hang around for days;
- on a re-approval, the gate runs again on every member whose run waits at `unconfirmed`: one
  whose plan passes it (§21.5) — it paused only on the approval — is confirmed by the system
  (`unconfirmed → confirmed`, the one system-actor path of that transition, §4.2);
- audited `rollout.approved` with, per member environment, its tier, `protected` and four-eyes, the
  expiry and whether it is a re-approval.

**What an approval binds.** This rollout's members, as the approval saw them (tier, protection,
four-eyes), the gate of §21.5 — creates-only plans in never-applied environments — and, per stack
(and branch), **one commit**: the first member run of a stack in the rollout plans the branch head
and its commit becomes the rollout's **pin** for that stack and branch; every later member run
there — another member of that stack, a retry — is triggered on that commit (§21.4 step 3), and
the gate refuses a plan on any other one (a member run started before the pin was known). A
commit pushed after the approval therefore reaches a stack only if that stack's first member run
had not started yet; the gate still judges that plan, and the approval never confirms a change to
existing infrastructure.

### 21.7 API, live updates, notifications

```
POST /api/v1/spaces/{space_id}/environment-clones                      # §21.2
POST /api/v1/rollouts            { space_id?, env_name | environment_ids }  # → the detail (preview)
GET  /api/v1/rollouts ?space_id=&state=        # summaries: state, members, done
GET  /api/v1/rollouts/{id}                     # detail
POST /api/v1/rollouts/{id}/approve | /retry | /cancel   # → the detail
WS   sub: rollout:{id}                         # membership-gated; signal {kind: rollout_event, rollout_id}
```

The detail: the rollout (state, `pause_reason`, creator, approver, approval expiry) and per member:
stack/env names, tier, `protected`, level, status, run id and state, plan summary, `auto_confirmed`
(its run was confirmed by the system), `waiting_reason` (why a `needs_confirmation` member's plan
stopped: changes, destroys, imports, forgets, another kind of action, a mock, a fallback, a check,
existing infrastructure, a commit other than the pin; else the approval no longer covering it —
expired, the approver's right, a member changed since the approval; or, for a queued run, that no
online worker can take it — labels or tool version, §7.2/§7.4), `expected_mocks` (outputs an
upstream outside the rollout has not published, a mock standing in) — plus the edges between members,
`can_approve {allowed, reason}` for the viewer, `approvable` (an approval is what the rollout waits
for: its first, or a re-approval, §21.6) and `approval_ttl_seconds` (the approval dialog states
the real duration). Creating needs `writer` in the space; approving, `can_apply` on every member;
retry and cancel, `writer`.

WS events invalidate the rollout's queries (DESIGN §6), like run events. Notifications (§17.1), to
the rollout's creator and approver, context `{rollout_id, name, …}` (no `run_id`); the inbox links
them to the rollout page:

- `rollout_paused` — on every pause and change of pause reason (context `reason`);
- `rollout_succeeded`, `rollout_failed`;
- `rollout_upstream_changed` — an upstream outside the rollout applied while a member that already
  planned waits or applies on the previous outputs (context `environment_id`, `upstream_env_id`,
  `upstream_run_id`, §21.4).

### 21.8 Audit taxonomy additions (extends §6.2)

The exhaustive list (each a `target_kind=rollout` event, except `environment.cloned` — the space —
and the run ones — the run); a clone's per-item events are the existing actions (§21.2, §6.2):

```
environment.cloned          # §21.2 summary (target: the space)
rollout.created             # user; context: name, environments
rollout.approved            # user; context: environments {id: {tier, protected, four_eyes}},
                            #   expires_at, re_approval
rollout.paused              # system; context: reason, previous_reason, from — on every pause and
                            #   change of reason
rollout.resumed             # system; paused → running; context: from, previous_reason
rollout.retried             # user
rollout.canceled            # user
rollout.succeeded / rollout.failed                    # system
run.triggered               # system, target the member run; context via=rollout, rollout_id,
                            #   environment_id, commit
run.confirmed               # system, target the member run; context via=rollout, rollout_id,
                            #   approved_by, approved_by_email (§21.5)
run.canceled                # user (the canceller), target each member run a cancel stops;
                            #   context via=rollout, rollout_id
```

### 21.9 Invariants preserved

- **`transition()` only** (CLAUDE §4.1): member runs, their auto-confirmation and their cancellation go
  through it; rollout states through `advance_rollout()`.
- **Same-transaction audit** (§6.3) for every clone item, rollout state change and auto-confirmation.
- **Secrets**: a clone never copies a literal sensitive value; nothing is returned in clear.
- **`can_apply`**: checked for every member at approval and again at each auto-confirmation; a
  destroy is never auto-confirmed; four-eyes holds between creator and approver, at the approval
  and at each auto-confirmation; a member whose tier, protection or four-eyes changed since the
  approval is not auto-confirmed.
- **No change to live infrastructure without a human on the plan**: the approval only ever confirms
  creates-only plans in environments never applied, on the rollout's pinned commit per stack.
- **One active run per environment** (§3.5) and **one active rollout per environment**.
- **Mocks** (§9.3): a member that consumed one never auto-confirms; its apply stays gated by
  `allow_mock_apply`, which a clone never turns on.
- **Sensitive outputs** are never propagated (§9.1) — unchanged.

---

## 22. Configuration export & import (post-MVP)

> **Status:** shipped (API, and UI in Settings → Space → Configuration). Module `app/portability/`.
> Extends §12 (two routes), §6.2 (four actions). A **logical** copy of a space's configuration, not a backup: it carries no
> secret, no history (runs, logs, audit), no state, no users. The physical backup — Postgres + S3 +
> the master key — is the operator's ([backup & restore guide](guide/backup-restore.md)).

**Need.** Version a space's configuration in Git and review its changes as a diff; move a space to
another instance; re-create a space after a mistake; seed a new instance from a reference one.

### 22.1 The document (`stackd.config`, version 1)

JSON (the API's own format; it converts to YAML losslessly). Every object is identified by its
**natural key**, never by a database id, so a document is portable between instances:

| Section | Key | Carries | Never carries |
|---|---|---|---|
| `tiers` | name | the tiers the space uses (`requires_four_eyes`, `repo_hooks_at_apply`, `position`) | — |
| `secret_sources` | name | `provider`, `config` (non-sensitive) | the bootstrap credential |
| `worker_pools` | name | `labels`, the launch config (`launch_mode`, `wakeup_url`, `max_launches`, `tools`, §7.6) | the pool token (stored hashed anyway), the wake-up API key |
| `variable_sets` | name | `description`, `auto_attach`, `selector`, `variables`, `attachments` (to a stack, an env or a tier, by name) | — |
| `aws_profiles` | name | the space's named AWS profiles (§10.6): both role ARNs, `region` | — |
| `stacks` | name | repo, `repo_auth_kind`, `module_repos`, `project_root`, `trigger_paths`, tool, `labels`, `variables`, platform `hooks`, `notification_targets`, `environments`; `has_repo_secret` / `has_webhook_secret` flags | the repo token / deploy key, the webhook secret |
| `stacks[].environments` | name in the stack | the settings of §3.2 (`tier`, `branch`, `autodeploy`, `protected`, four-eyes, `managed_state`, `allow_*_apply`, unmanaged backend config, `var_files`, `drift_check_enabled`, `labels`, `position`), `variables`, `hooks`, `notification_targets`, `cloud_integration` (named `profiles` and `state_profile` included, §10.6) | operational columns: `locked`, head/staleness (§9.6), drift status (§19) |
| `dependencies` | (upstream, downstream) | `trigger_policy`, `references` (output → input, `mock_value`) | — |

- **Variables**: `{kind, name, hcl, sensitive, value, secret}`. A **sensitive value is never
  exported** (CLAUDE.md invariant 3): `value: null`. A secret reference (§15) exports its locator
  `{source, ref, fallback_mode}` — never a static fallback value.
- **Edges belong to their downstream's space**: a space's document carries every edge *into* its
  environments; an upstream of another space is named `{space, stack, environment}` (a ref without
  `space` is in the imported space).
- `stacks[].id` / `environments[].id` are the source's ids — informational, they only feed the
  import's `id_map` (to move managed state, §22.4).
- A variable referencing **another space's** secret source (a row predating the §15.1 check; the
  claim fails it closed) is left out, listed as `secret_reference_out_of_space` without naming that
  source.
- **GitHub connections** (§18.2) belong to an instance and are not exported. Importing a `github_app`
  stack whose account is not connected on the target reports the item `github_app` in
  `missing_secrets`: its runs fail until an admin connects it.
- `missing_secrets` lists what the export left out (for the reader); the import ignores it and
  computes its own against the target.
- The document is strict (`extra="forbid"`): an unknown field — a typo in a hand-edited file — is a
  **422**, never silently dropped. Natural keys must be unique (422 otherwise).
- Notification target URLs are exported as the notification routes return them: a Slack incoming-webhook URL
  is a credential of its own — treat an exported file as confidential.

### 22.2 Export — `GET /api/v1/spaces/{id}/export`

**Space admin** (effective role, §2.4; an instance admin reaches every space). Returns the
document (`Content-Disposition: attachment`), sorted by name so two exports of an unchanged space
are identical but for `exported_at`. Audited `space.config_exported` (context: counts) — reading a
whole space's configuration at once is worth a line in the journal.

### 22.3 Import — `POST /api/v1/spaces/{id}/import[?dry_run=true]`

**Space admin.** Body: a document. **Merge semantics** — each object is created when missing,
updated when it differs (matched by its natural key), and **nothing absent from the document is
deleted** (a deletion stays an explicit act through the API). All or nothing, in one transaction;
`dry_run=true` computes the same report and rolls back.

- **Validation reuses the endpoints' rules**: the tier catalog, tool version syntax, the
  notification URL SSRF check (§13 "Outbound notifications", its DNS half included), the dependency cycle check (§3.8,
  422 aborts the whole import), a secret reference staying in its space (§15.1), an upstream of
  another space requiring `writer` there (§3.8).
- **Secrets are never invented.** A sensitive variable without a value in the document keeps the
  target's existing value (unchanged), is flagged sensitive if the target held it in clear, and is
  **not created** when missing (`skipped: value_required` + `missing_secrets`). An operator may
  fill a value in by hand before importing: it is then stored encrypted, like a write through the
  API. A missing secret source can't be created (no bootstrap credential): reported, and the
  variables referencing it are skipped. A static fallback is never in a document: a reference
  imported with `fallback_mode: static` and no stored fallback falls back to `error` (fail closed,
  §15.2) and is reported.
- **Autodeploy waits for secrets** (as a clone, §21.2): an environment the import *creates* with
  `autodeploy: true` stays `autodeploy: false` when the import reports any missing secret
  (warning `autodeploy_off`, reason `left_to_fill`) — a push must not plan and apply with an input
  falling back to another layer's value. `protected` still forces `autodeploy` off (§3.2).
- **Instance-wide items** follow their own endpoints' gates. Creating a **tier** needs the instance
  admin role (403 otherwise — the catalog governs every space); an existing tier is **never
  modified** by an import (a difference is a `tier_differs` warning). The space's **`aws_profiles`**
  (merged by name, none removed; more than 50 in the end → 422), **cloud integrations**,
  **worker pools** and a change to a **secret source's `config`** (PATCH …/secret-sources is
  instance admin, §15) need the instance admin role; for a space admin they are skipped
  (`instance_admin_required`), never forced. A created pool's token is returned once in
  `worker_pool_tokens` (never in a dry run); an existing pool's labels and launch config are not
  changed (warnings `worker_pool_labels_differ`, `worker_pool_launch_config_differs`), and a pool
  name taken by another space is skipped. The wake-up key is never in a document: an `on_demand`
  pool is created `manual` with the rest of its launch config, and a `worker_pool_wakeup_key_required`
  warning — re-enter the key, then switch it to `on_demand` (§7.6).
- **Platform hooks** are matched by (stage, name) on their stack/env, **notification targets** by
  name; a name held twice on the target is ambiguous → skipped.
- A notification URL is SSRF-checked (DNS included) only when it is written (new or changed): an
  unchanged URL was vetted when stored. An upstream of another space that is missing **or** not
  writable gets the same `upstream_not_found` — an import reveals no other space's names.
- **Audit**: every write is audited with the action its endpoint uses (`stack.created`,
  `environment.updated`, `variable.created`, `hook.updated`, `dependency.created`…) plus context
  `via: import`, in the same transaction (§6.3); new: `variable_set.attachment_updated` (an
  attachment's priority) and `dependency.updated` (policy / references); the import itself is
  `space.config_imported` (summary, source).

**Response**: `{dry_run, summary {created, updated, unchanged, skipped}, changes [{op, kind, path,
fields?}], skipped [{kind, path, reason}], missing_secrets [{path, item}], warnings [...], id_map
{stacks, environments}: {source id → target id}, worker_pool_tokens [{name, token}]}`. `path` names
the object in the document (`stacks/network/environments/prod/variables/terraform/region`).

### 22.4 What an import does not move

Managed state, run history, logs, audit, users and memberships. To move a space between instances:
export → create the secret sources on the target → import (dry run first) → fill
`missing_secrets` → for each managed-state environment, move its state with the import session
(§11.4) using `id_map` → only then let runs flow. Within one instance (same S3 bucket), the state of
an environment is keyed by its id: an environment re-created by an import starts with no state.

### 22.5 Invariants preserved

- **Secrets** (CLAUDE §4.3): no sensitive value, credential, token or static fallback is ever
  written to a document; an import never creates a secret it was not given.
- **Same-transaction audit** for every write (§6.3).
- **Permissions**: nothing an import does is allowed that its endpoint would refuse the same user
  (space admin floor; instance admin for tiers, cloud integrations, pools).
- **No silent loss**: nothing is deleted; whatever could not be imported is in `skipped` /
  `missing_secrets`.

---

## 23. Service accounts & API tokens (post-MVP)

> **Status:** shipped (API, and UI in Settings → Service accounts). Module `app/service_accounts/`,
> migration 0035. Extends §2.2 (`users.kind`), §2.4 (`can_apply`), §6.2, §12.

**Need.** The human API only accepted Google sessions (15-min access tokens): nothing could be
automated — a CI job triggering a plan, a scheduled configuration export (§22), a script reading
the queue.

**Model.** A service account is a `users` row with `kind = 'service'` (`kind` enum `human |
service`, default `human`): no `google_sub` (nullable now; a check keeps it required for a human),
an email `<name>@service-accounts.stackd.invalid` (RFC 2606 — never deliverable), `name` matching
`^[a-z0-9][a-z0-9-]{0,62}$`, unique (partial unique index on `email` where `kind = 'service'`, migration 0036; a concurrent duplicate is a 409). It is no `@mention` target and has no inbox (`notify` skips it). Being a user, it gets everything users have — space memberships (§2.4),
the audit actor (its email), membership-gated access — with three restrictions:

1. **Instance role ∈ {reader, writer}** (422 otherwise, on create and on `PATCH /users/{id}`): no
   instance-admin token. Space-level rights — up to a space's `admin`, e.g. for config
   export/import (§22) — come from its memberships, granted explicitly.
2. **No space by default**: unlike a new Google user, it is enrolled in no space; an admin grants
   it one (`PUT /spaces/{id}/members`). Least privilege for a credential living in a CI system.
3. **It never decides**: `can_apply` is false for a service account and its effective
   `can_destroy` is false, whatever its role, tiers or memberships. So it cannot confirm an apply,
   approve a rollout (§21.6), trigger or confirm a destroy, run a mutating command (§4.3), supply a
   break-glass value (§15.4) — every apply-level act stays a named human's (§2.4). It can read,
   trigger plans (`triggered_by = manual`, its id as `trigger_user_id`; any authorized human
   confirms them — four-eyes is trivially met, the triggerer being no human), and do whatever its
   space role allows outside the apply gate (configuration writes, export/import).

**Tokens** (`api_tokens`: `id, user_id, name, token_hash unique, prefix, expires_at, last_used_at,
revoked_at, created_by_user_id, created_at`): `stkd_` + 32 random bytes (urlsafe). Only the SHA-256
is stored; the raw token is returned **once** at creation. Always expiring (`expires_in_days` 1–365,
default 90), revocable. Sent as `Authorization: Bearer stkd_…` on the human API (`/api/v1`); not
accepted on the WebSocket, the worker API or the state backend. An unknown, revoked or expired token,
or a disabled account, gets the same **401**. `last_used_at` is a hint (written at most once a
minute, outside the request's transaction), not an audit record.

**API** (instance admin):

```
GET|POST /api/v1/service-accounts                      # {name, role: reader|writer}
GET|POST /api/v1/service-accounts/{id}/tokens          # POST {name, expires_in_days} → token, once
DELETE   /api/v1/service-accounts/{id}/tokens/{tid}    # revoke
PATCH    /api/v1/users/{id} {disabled: true}           # disable the account: every token stops
```

**Audit**: `service_account.created`, `api_token.created`, `api_token.revoked` (context: token id,
name, display prefix — never the token); every action taken with a token is audited as usual, with
the service account as actor.

**Invariants preserved**: the apply gate (CLAUDE §4.4) — a service account never passes it; secrets
(§4.3) — a token is stored hashed and shown once, never logged or audited; same-transaction audit.

---

## 24. Bulk plans (post-MVP)

> **Status:** shipped. Module `app/bulk_plans/`, migration 0058. Extends §3.5 (`runs.bulk_plan_id`),
> §7.2 (claim order), §13 (secrets), §17 (no notification).

**Need.** After a change shared by many stacks (a module, a provider version), or before a day of
applies: know what would change across tens or hundreds of environments, without opening each one.

**Model.** `bulk_plans(id, space_id, created_by_user_id, created_at)` — nothing else: what came out
is read from the runs, never stored twice. Each chosen environment gets one **`proposed`** run
(§4.2), `triggered_by=manual`, `bulk_plan_id` set, on the head of the environment's branch.

**Rules.**

- **Read-only.** Being `proposed`, a run ends at `finished` whatever its diff: no saved plan, no
  confirmation, no autodeploy, `ro` state token, plan role. Applying goes through a normal run of the
  environment, which plans again.
- **Who**: `writer` in the space to create and cancel, any member to read. One to 500 environments of
  that space, all or nothing (`422 Unknown environment` names those that are not in it).
- **After everyone else's**: the claim (§7.2) and the on-demand launches (§7.6) take other runs
  first, then bulk plans, then drift checks. The one active run per environment (§3.5) and
  `environment.locked` hold as for any run: such a run waits. Waiting bulk runs do not count as stuck
  in the queue's badge (DESIGN §5.5).
- **Secrets are injected** (§13). Withholding them protects from a pull request's unreviewed code; a
  bulk plan reads the environment's own branch, as any plan a writer can already trigger. Without
  them most plans would fail or report false changes.
- **No notification** per run (§17), in-app or outbound.

**Outcomes.** One per run, computed in SQL — the one definition behind the counts and the detail:

| Outcome | When |
|---|---|
| `waiting` | `queued` |
| `running` | claimed, not over |
| `review` | `finished`, and not provably unchanged (next line) |
| `unchanged` | `finished` with **no change**, every input real (no mock, no secret fallback) and no check that warned |
| `failed` | `failed` |
| `canceled` | `canceled` or `discarded` |

Whether the plan had changes is the worker's `has_changes` (`plan -detailed-exitcode`), kept in the
payload of the `finished` `run_event`. `plan_summary` cannot say it: a plan that changes only outputs
counts no resource.

**API.** `POST /api/v1/bulk-plans` `{space_id, environment_ids}` → 201 and the detail;
`GET /api/v1/bulk-plans?space_id=` → the latest 20 with `counts`; `GET /api/v1/bulk-plans/{id}` →
`counts` and `runs` (`run_id`, `environment_id`, `stack_name`, `env_name`, `tier`, `autodeploy` —
whether a normal plan there applies by itself —, `state`, `outcome`, `has_changes`, `plan_summary`,
`used_mocks`, `used_secret_fallback`, `warned_checks`, `error`, `commit_sha`, `finished_at`);
`POST /api/v1/bulk-plans/{id}/cancel` cancels the runs no worker took yet, lets the others finish, and
is idempotent. Planning the failed ones again is a new bulk plan.

**Live.** WS `bulk_plan:<id>` relays its runs' `run_event` signals (members of the space).

**Audit.** `bulk_plan.created` (`environments`: how many) and `bulk_plan.canceled` (`canceled_runs`),
with each run's own `run.triggered` (carrying `bulk_plan_id`) and `run.canceled` — same transaction.

**Out of scope.** Applying in bulk: that is a rollout (§21).
