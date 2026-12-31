# Cloud credentials via OIDC

Stackd hands each run **short-lived, per-phase cloud credentials** instead of static
access keys. Stackd is itself an OIDC issuer: at claim time it signs a workload token
scoped to the run, and AWS exchanges that token for an IAM role via
`AssumeRoleWithWebIdentity`. There are **no static AWS keys** stored anywhere.

The token subject is the basis of every trust policy:

```
sub = run:<tier>:<stack>:<phase>      e.g.  run:prod:core-network:apply
```

!!! note "Plan and apply assume different roles"
    A `plan` job and an `apply` job get tokens with different `phase` segments and
    therefore assume **different IAM roles**: `plan` is read-only, `apply` is write.
    A PR plan physically cannot modify infrastructure. A [command run](commands.md) gets
    the `apply` role for a mutating command (`import`, `state rm`…) and the `plan` role
    for a read-only one.

The token expires after `session_duration`, capped per phase: 30 min for `plan`, and the
apply window (the apply budget + grace, 20 min by default) for `apply` — so apply
credentials never outlive the job they were minted for. An environment that only inherits the
profiles of its space has no `session_duration`: its token lasts that cap.

Besides `iss` (`STACKD_PUBLIC_URL`), `sub`, `aud` (always `sts.amazonaws.com`), `iat` and `exp`,
the token carries `environment`, `tier`, `stack`, `phase`, `environment_id`, `run_id` and
`triggered_by`.

## How the issuer works

Stackd exposes a standard OIDC discovery surface, RS256-signed:

```
GET /.well-known/openid-configuration   → issuer, jwks_uri, alg RS256
GET /oidc/jwks                          → public keys (kid, with rotation overlap)
```

AWS STS fetches the JWKS from these endpoints to validate the workload token.

!!! warning "The issuer must be publicly reachable over HTTPS"
    AWS STS calls `/.well-known/openid-configuration` and `/oidc/jwks` directly. The
    Stackd issuer URL must be reachable from AWS over HTTPS — a private-only deployment
    will fail every `AssumeRoleWithWebIdentity`. Expose `/.well-known/openid-configuration` and
    `/oidc/jwks` publicly, even if the rest of the API stays private.

## The signing key

Whoever holds the issuer's private key can mint a token for any role that trusts Stackd, so in
production the key lives in **AWS KMS**: the API signs through `kms:Sign` and never sees the
private key. A production API refuses to start on a local key unless you acknowledge it
(`STACKD_ALLOW_LOCAL_SIGNER=true`).

| Setting | Default | Purpose |
|---|---|---|
| `STACKD_OIDC_SIGNER` | `local` | `kms` (production) or `local` (a key AES-GCM encrypted in the database) |
| `STACKD_OIDC_KMS_KEY_ARN` | — | the KMS key: asymmetric, `RSA_2048` or larger, usage `SIGN_VERIFY` |

The API's IAM identity needs only `kms:Sign` and `kms:GetPublicKey` on that key:

```json
{
  "Effect": "Allow",
  "Action": ["kms:Sign", "kms:GetPublicKey"],
  "Resource": "arn:aws:kms:eu-west-1:123456789012:key/…"
}
```

Switching `STACKD_OIDC_SIGNER` to `kms` is the whole migration: on the next token it signs, the
issuer rotates from its local key to the configured KMS key.

**Rotation.** `POST /api/v1/oidc/keys/rotate` (admin) makes a new key the signing one — a new KMS
key named in `{"kms_key_arn": "…"}`, or a new local key on a local issuer. The previous key stays
in the JWKS, so the tokens it signed keep verifying, and leaves it automatically once the longest
of them has expired: the longer of the plan cap (30 min) and the apply window, plus five minutes
of clock skew — 35 minutes with the defaults.
`GET /api/v1/oidc/keys` lists the keys and their status. Both rotations and retirements are
audited (`oidc_key.rotated`, `oidc_key.retired`).

## 1. Configure the cloud provider (AWS)

On the AWS account, create an **IAM OIDC identity provider** trusting the Stackd issuer — its URL
is `STACKD_PUBLIC_URL` (the token's `iss`), its audience (client ID) `sts.amazonaws.com` — then the
roles each run will assume. No Terraform module for this ships with Stackd yet, but once the
profiles or the integration are saved (step 2) Stackd **generates** the provider ARNs and every
trust policy for you (step 3).

Use a separate role per phase:

- `plan_role_arn` → a **ReadOnly** role (plus access to the state backend).
- `apply_role_arn` → a **scoped write** role.

Each role's trust policy filters on the `sub` claim. The wildcard covers **only the
`stack` segment** — `tier` and `phase` are always pinned:

```hcl
# Trust policy of the prod APPLY role — refuses everything else
condition {
  test     = "StringEquals"
  variable = "stackd.example.com:aud"
  values   = ["sts.amazonaws.com"]
}
condition {
  test     = "StringLike"
  variable = "stackd.example.com:sub"
  values   = ["run:prod:*:apply"]   # any stack, but tier=prod AND phase=apply
}
```

!!! warning "Never wildcard `tier` or `phase`"
    A trust policy that left the tier or phase open (`run:*:*:*`) would cancel the
    double lock. The AWS-side `tier` filter is the second half of the apply guard: even
    if the API were bypassed, STS refuses to mint prod-write credentials for a non-prod
    token. Keep `tier` and `phase` fixed in every condition.

!!! warning "One apply role per tier"
    A role shared by environments of several tiers needs one `sub` value per tier
    (`run:dev:*:plan`, `run:staging:*:plan`). That is fine for a read-only plan role. An
    **apply** role shared across tiers lets a lower tier's apply token assume it — the tier
    lock is gone for that role. Give each tier its own apply role.

## 2. Declare the roles

There are two places, and most setups need only the first:

| Your code… | Declare | Where |
|---|---|---|
| names its AWS profiles (`profile = "…"`) | [the profiles of the space](#aws-profiles-of-a-space), **once** | **Settings → AWS profiles** |
| names no profile | [a cloud integration](#a-cloud-integration-per-environment): one default pair of roles | each environment's **Settings → Cloud integration (OIDC)** |
| names profiles, but one environment needs other roles under the same name | both: the environment's profile replaces the space's | — |

### AWS profiles of a space

Terraform written for people who sign in with AWS SSO usually **names its profiles**: a provider
with `profile = "prod-admin"`, a backend `.config` file with `profile = "tfstates"`, a
`terraform_remote_state` whose `config` carries a `profile` — often in other AWS accounts. In CI
such code fails (`failed to get shared config profile`), unless something defines those names.

Declare each name once in the space, with the role its plans and its applies assume:

```bash
curl -s -X PUT localhost:8000/api/v1/spaces/$SPACE/aws-profiles -H "$AUTH" \
  -H 'content-type: application/json' -d '{
  "profiles": {
    "prod-admin": {
      "plan_role_arn":  "arn:aws:iam::111111111111:role/stackd-prod-plan",
      "apply_role_arn": "arn:aws:iam::111111111111:role/stackd-prod-apply"
    },
    "tfstates": {
      "plan_role_arn":  "arn:aws:iam::222222222222:role/stackd-tfstates-plan",
      "apply_role_arn": "arn:aws:iam::222222222222:role/stackd-tfstates-apply",
      "region": "eu-west-1"
    }
  }
}'
```

That is all: **every environment of the space** gets these profiles, new ones included, and its code
runs unchanged. There is nothing to pick per environment — a profile the code does not name is
never assumed. In the UI: **Settings → AWS profiles**, one row per profile. An environment's
**Settings → Cloud integration (OIDC)** shows the ones it inherits, and tests them.

- Reading them takes access to the space; changing them takes the **instance admin** role, and is
  audited (`space.aws_profiles_updated`). A `PUT` replaces the whole set.
- Send the set you started from as `"expected": {…}` next to `profiles` to get a `409`, rather than
  undo someone else's change, when it has moved on. The UI does it.
- Code that names **no** profile keeps the static AWS credentials of its variables, if any, else the
  worker's own. To give it a role, add a cloud integration to the environment.
- With inherited profiles only, a plan may run longer than its 30 min token, but it can no longer
  assume a role after that. An apply's token lasts the whole apply window.
- The rules of a profile are [the same everywhere](#named-profiles-of-an-environment).

!!! warning "Any stack of the space may name any of its profiles"
    What keeps a dev run out of a production role is that role's **trust policy**, not Stackd: the
    run's token says `run:dev:…`, and a role that trusts `run:prod:*:apply` only refuses it. So pin
    the tier in every trust policy, and give each tier its own profile. If two tiers use the **same
    profile name** (a staging environment whose code says `prod-admin`), either trust both tiers —
    their applies then share a role — or give those environments their own roles under that name, in
    their cloud integration.

### A cloud integration, per environment

A `cloud-integration` belongs to **one environment**: it gives the default roles of its runs, and
its own named profiles. The resource is CRUD over:

```
GET|PUT|DELETE /api/v1/environments/{id}/cloud-integration
```

```bash
curl -s -X PUT localhost:8000/api/v1/environments/$PROD/cloud-integration -H "$AUTH" \
  -H 'content-type: application/json' -d '{
  "provider": "aws",
  "plan_role_arn":  "arn:aws:iam::123456789012:role/stackd-prod-plan",
  "apply_role_arn": "arn:aws:iam::123456789012:role/stackd-prod-apply",
  "region": "eu-west-1",
  "session_duration": 3600
}'
```

Writing or deleting it is admin-only and audited (`cloud_integration.created`, `.updated`,
`.deleted`); `session_duration` defaults to 3600 s, must be between 900 and 43200 s (the STS bounds), and is capped per phase as above. AWS is the MVP
target; GCP and Azure come later.

### Named profiles of an environment

An environment can define profiles of its own, next to the ones of its space. One of the same name
**replaces** the space's, both roles and the region together:

```bash
curl -s -X PUT localhost:8000/api/v1/environments/$PROD/cloud-integration -H "$AUTH" \
  -H 'content-type: application/json' -d '{
  "plan_role_arn":  "arn:aws:iam::111111111111:role/stackd-prod-plan",
  "apply_role_arn": "arn:aws:iam::111111111111:role/stackd-prod-apply",
  "region": "eu-west-1",
  "profiles": {
    "prod-admin": {
      "plan_role_arn":  "arn:aws:iam::111111111111:role/stackd-prod-plan",
      "apply_role_arn": "arn:aws:iam::111111111111:role/stackd-prod-apply"
    },
    "tfstates": {
      "plan_role_arn":  "arn:aws:iam::222222222222:role/stackd-tfstates-plan",
      "apply_role_arn": "arn:aws:iam::222222222222:role/stackd-tfstates-apply",
      "region": "eu-west-1"
    }
  }
}'
```

The same code keeps running by hand: people keep their own `~/.aws/config` with the same profile
names, and Stackd's runs resolve them to the roles above. Each job gets the role of its phase for
every profile — the plan roles for a plan, the apply roles for an apply — all assumed with the
job's one token.

The default roles are optional as soon as the integration has a profile: give both, or neither.

Rules, for a space's profiles too (a `422` otherwise): at most 50 profiles; a name of letters, digits, `.`, `_` and `-`
(64 characters at most, starting with a letter or digit); `default` is reserved (it is the
integration's default roles); both role ARNs are IAM role ARNs; `region` is optional. A `PUT` replaces
the whole set. In the UI, the environment's **Settings → Cloud integration (OIDC)** panel edits
them as rows.

**IAM side.** A profile's role is a role like the others: in **its** account, create the IAM OIDC
identity provider for Stackd's issuer, and give the role a trust policy with the **same** `aud` and
`sub` conditions as the default roles — `tier` and `phase` pinned, so a profile's apply role trusts
`run:prod:*:apply` and nothing else.

!!! note "A plan role on an S3 backend with `use_lockfile`"
    With unmanaged state on an S3 backend using `use_lockfile = true`, a plan takes the state lock:
    the plan role of the backend's profile needs `s3:PutObject` and `s3:DeleteObject` on the
    `<key>.tflock` objects (and only read access to the state object itself).

### The state backend identity

With **unmanaged state** (`managed_state: false`, the repo keeps its own S3 backend), the state
bucket often lives in a shared account and needs an identity of its own — not the environment's
plan and apply roles. Designate one of the named profiles as that identity with `state_profile`:

```bash
curl -s -X PUT localhost:8000/api/v1/environments/$PROD/cloud-integration -H "$AUTH" \
  -H 'content-type: application/json' -d '{
  "plan_role_arn":  "arn:aws:iam::111111111111:role/stackd-prod-plan",
  "apply_role_arn": "arn:aws:iam::111111111111:role/stackd-prod-apply",
  "profiles": {
    "tfstates": {
      "plan_role_arn":  "arn:aws:iam::222222222222:role/stackd-tfstates-plan",
      "apply_role_arn": "arn:aws:iam::222222222222:role/stackd-tfstates-apply"
    }
  },
  "state_profile": "tfstates"
}'
```

Every `init` of the environment then ends with `-backend-config=profile=tfstates`, after the
environment's backend config file and inline values: it wins over a `profile` written in the repo's
backend configuration, and an `assume_role` there still applies, chained from the profile's role.
A plan reads the state and takes the lock with the profile's **plan** role; an apply (or a mutating
command) writes it with its **apply** role.

- `state_profile` must be one of the integration's own `profiles` (a `422` otherwise). For a profile
  of the **space**, name it where the backend is configured instead: in the repo's backend file, or
  as `profile` in the environment's inline backend config.
- It cannot be combined with a `profile` key in the environment's inline backend config: Stackd
  refuses either change (`422`) rather than ignore one of them. Drop `profile` from the backend
  config — the state profile replaces it.
- It is ignored while the environment uses managed state: Stackd's own HTTP backend needs no AWS
  identity.
- A `terraform_remote_state` block naming that profile reads with it too (it is a named profile);
  a block naming **no** profile runs as the default role, which then needs read access to that
  state.

**IAM side**, in the bucket's account: an IAM OIDC identity provider for Stackd's issuer, and the
two roles with the usual trust conditions (`tier` and `phase` pinned). The plan role gets
`s3:ListBucket` on the bucket, `s3:GetObject` on the state key, and `s3:PutObject` /
`s3:DeleteObject` on `<key>.tflock` (or read/write on the DynamoDB lock table); the apply role also
`s3:PutObject` on the state key. With SSE-KMS, add `kms:Decrypt` and `kms:GenerateDataKey` (a plan
writes the lock object, encrypted too) on the bucket's key, and `kms:Encrypt` for the apply role.
Stackd generates these policies as templates — see the next step.

## 3. Generate the AWS side

Stackd knows the issuer, the `sub` format and every role you declared, so it generates the IAM
documents rather than leave you to write them — for the profiles of a space, with the tiers you
want to trust, and for an environment's integration, with its own tier:

```bash
curl -s "localhost:8000/api/v1/spaces/$SPACE/aws-profiles/aws-setup?tier=prod" -H "$AUTH"
curl -s localhost:8000/api/v1/environments/$PROD/cloud-integration/aws-setup -H "$AUTH"
```

In the UI: the **AWS setup** section of **Settings → AWS profiles** (tick the tiers: nothing tells
Stackd which ones a profile is meant for) and of the environment's **Settings → Cloud integration
(OIDC)**, readable by every member once roles are saved. It holds:

- the **issuer** and the **audience** to give the IAM OIDC identity provider;
- one **provider ARN per AWS account** that holds a role — the default roles' account, each named
  profile's, the state bucket's — `arn:aws:iam::<account>:oidc-provider/<issuer host and path>`
  (`arn:aws-us-gov:` or `arn:aws-cn:` when the role ARN says so);
- one **trust policy per role**, ready to paste: the provider of the role's account as
  `Federated` principal, `aud = sts.amazonaws.com`, and `sub = run:<tier>:*:plan` or
  `:apply` — the tier and the phase pinned, only the stack a wildcard;
- with a state backend identity, the **permission policy templates** of its plan and apply roles,
  with `<STATE_BUCKET>`, `<KEY_PREFIX>`, `<KMS_KEY_ARN>` and `<LOCK_TABLE_ARN>` placeholders —
  Stackd does not know the bucket nor the key (they are in your repo's backend file). In the UI,
  type them in the fields above the templates to fill the placeholders; nothing you type is sent
  or saved. The DynamoDB lock table (legacy `dynamodb_table`) and SSE-KMS statements are
  optional: add them only if your backend uses them;
- **warnings**: a role used both as a plan and an apply role (plan tokens, a pull request's
  included, could then assume a write role), an issuer that is not HTTPS, a state backend identity
  on an environment whose state Stackd manages, several tiers ticked at once (they would share the
  apply roles).

The walkthrough:

1. **Declare the roles** (step 2): the profiles of the space, and the integration of an environment
   that needs one. Save.
2. **Create the OIDC identity providers**: open **AWS setup**, and in **each account listed**
   create an IAM OIDC identity provider with the issuer as its URL and `sts.amazonaws.com` as its
   audience. Its ARN must be the one listed.
3. **Create or update the roles**: paste each role's trust policy as its trust relationship, and
   give it its permissions — for the state roles, the filled-in templates.
4. **Test the plan roles** (step 4). Fix what STS refuses, test again.

## 4. Test the plan roles

A built-in **AssumeRole test** verifies the trust chain without launching a run:

```bash
curl -s -X POST localhost:8000/api/v1/environments/$PROD/cloud-integration/test -H "$AUTH"
```

It (admin-only) signs one probe `plan` token and attempts the `AssumeRoleWithWebIdentity` on
**every plan role**: the default one, then each named profile's — the state backend identity's
included, flagged, and the ones inherited from the space (`inherited: true`) — each through the STS endpoint of its own region (else the integration's). A
fast way to catch a missing identity provider in one account, a too-narrow `sub` condition, or an
unreachable issuer. The answer is always a `200` with one result per role:

```json
{
  "ok": false,
  "results": [
    {"target": "default", "state_backend": false, "inherited": false,
     "role_arn": "arn:aws:iam::111111111111:role/stackd-prod-plan", "region": "eu-west-1",
     "ok": true, "assumed_role": "arn:aws:sts::111111111111:assumed-role/stackd-prod-plan/stackd-test-…"},
    {"target": "tfstates", "state_backend": true, "inherited": false,
     "role_arn": "arn:aws:iam::222222222222:role/stackd-tfstates-plan", "region": "eu-west-1",
     "ok": false, "error": "An error occurred (AccessDenied) when calling the AssumeRoleWithWebIdentity operation: …"}
  ]
}
```

`ok` is true when every plan role **of the environment's own** was assumed; one refusal never stops the others, and its
`error` is the STS message as is. The **Test plan roles** button shows the same table.

A refusal is **expected** for a profile of the space (`"inherited": true`) whose role does not trust
this environment's tier: a dev environment is refused the production roles. It does not change `ok`,
and only matters if the environment's code names that profile — the trust policy to fix is then in
**Settings → AWS profiles → AWS setup** of the space.

!!! note "Apply roles are never tested"
    Testing an apply role would take signing an **apply**-phase token outside an apply job —
    precisely what the double lock forbids. The UI lists them as "not testable from the UI
    (requires an apply-phase token)": a real apply is their first test, so check their trust
    policies against the generated ones.

## What the agent injects

When the environment has default roles, the worker exports, **to tofu and to platform hooks only**:

```
AWS_WEB_IDENTITY_TOKEN_FILE = <path to the token file, outside the checkout>
AWS_ROLE_ARN                = <plan_role_arn | apply_role_arn for this phase>
AWS_ROLE_SESSION_NAME       = stackd-<run_id>
AWS_REGION                  = <region, when the integration sets one>
AWS_CONFIG_FILE             = <path to a generated AWS config file, beside the token file>
AWS_SHARED_CREDENTIALS_FILE = /dev/null
```

The generated config file has a `[default]` section with the phase's default role, and one
`[profile <name>]` section per named profile, each with `role_arn`, `web_identity_token_file`
(the job's token), `role_session_name = stackd-<run_id>` and its `region` when set. `AWS_PROFILE`
is never set: code that names no profile runs as the default role, code that names one gets that
profile's role. Region precedence is the AWS SDK's: a `region` in the code, then `AWS_REGION`
(the integration's, else a run variable), then the profile's own `region`.

With named profiles and **no default role**, the config file has no `[default]` section and the first
four variables are not set: only code that names a profile gets a role. On a worker with the `local`
runner, the config file then also holds the host's own profiles, and `AWS_SHARED_CREDENTIALS_FILE`
names a copy of its credentials file — both without the names Stackd defines.

These files are written right before each tofu command or platform hook and deleted right after:
none is ever on disk while a repo hook runs.

The AWS SDK inside the providers performs the AssumeRoleWithWebIdentity natively. The
session name ties every CloudTrail entry back to the run — and thus to the human who
confirmed the apply.

These variables are **never** exported to repo hooks (a `.stackd.yml` pushed via PR must
not be able to assume the apply role and exfiltrate). Platform hooks always get them. See
[Hooks](hooks.md#what-hooks-can-see).

## Fallback and coexistence

With no cloud integration and no profile in the space, Stackd falls back to classic static variables
(for example an `aws-credentials` variable set).

With named profiles and **no default role**, both live side by side: code that names a profile
assumes its role, code that names none uses the static variables. Of those variables, only
`AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` are dropped, since Stackd writes that file.
On a worker with the `local` runner, the host's own `~/.aws` keeps working too, except for the
profile names Stackd defines: those always take the roles declared here.

With **default roles**, the OIDC role is the job's **only** AWS identity: Stackd drops every
static AWS credential resolved for the environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
`AWS_SESSION_TOKEN`, `AWS_PROFILE`, `AWS_CONFIG_FILE`, the credential files…) before the job
starts — the AWS SDK would otherwise use them before the OIDC token — and the worker drops its own;
the only AWS config a job reads is the generated one. The environment's
cloud panel warns about each one it drops (by name), and the run's inputs show it as
**Not passed (OIDC)**. Settings such as `AWS_REGION` are kept.

## See also

- [Runs & approvals](runs-and-approvals.md)
- [Hooks](hooks.md)
- [SPECS §10 — Dynamic cloud credentials](../SPECS.md)
