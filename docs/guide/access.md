# Roles, tiers & spaces

Three things decide what you can do in Stackd:

- your **role**: what kind of action you may take;
- your **allowed tiers**: on which environments you may confirm an apply;
- the **space**: where that role and those tiers apply.

## Roles

Each role includes the ones above it.

| Role | Can also |
|---|---|
| `reader` | see the space's stacks, environments, runs, logs and outputs; comment on a run |
| `writer` | create and change stacks, environments, variables, hooks, dependencies and notification targets; trigger plans and read-only [commands](commands.md); discard or cancel a waiting run; create a rollout; import from GitHub |
| `approver` | confirm an apply, stop one, run a mutating command, approve a rollout, acknowledge an outside change — on their **allowed tiers** only |
| `admin` of a space | manage the space's members; export and import its configuration |
| `admin` of the instance | manage users, tiers, spaces, service accounts, worker pools, secret sources, AWS profiles, cloud integrations and GitHub connections; force-unlock a state; read the audit. Reaches every space, member or not |

An admin does not skip the tier check: to confirm an apply, an admin needs the tier in their set too.

**May destroy** is a separate right. Triggering or confirming a destroy needs it, on top of the rest.

## Tiers

A **tier** is a label for how sensitive an environment is. Every environment has one. Stackd starts with
`dev`, `staging` and `prod`, and you can add your own (`qa`, `sandbox`…).

Tiers have no order. A person holds a **set** of them: `{dev, prod}` confirms in dev and prod, not in
staging.

```mermaid
flowchart LR
  A["Confirm an apply"] --> B{"Role is approver<br/>or admin?"}
  B -->|no| X["Refused"]
  B -->|yes| C{"Environment's tier<br/>in allowed tiers?"}
  C -->|no| X
  C -->|yes| D{"Destroy run?"}
  D -->|"yes, without<br/>May destroy"| X
  D -->|"no, or with<br/>May destroy"| E["Allowed,<br/>four-eyes permitting"]
```

A tier also carries two settings:

| Setting | Effect |
|---|---|
| **Require four-eyes** | whoever triggered a run cannot confirm it ([Four-eyes](runs-and-approvals.md#four-eyes)). On for `prod` at the start |
| **Allow repo hooks at apply** | hooks from the repository may run in the apply job ([Hooks](hooks.md#repo-hooks-at-the-apply-stages)). Off everywhere at the start |

### Create or change a tier

As an instance admin, open **Settings → Tiers**. Type a name, keep or clear **Require four-eyes**, and
click **Add tier**. The **⋯** menu of a tier changes its settings, its place in the list, or deletes it.
A change that weakens a protection asks you to type the tier's name.

```bash
curl -s -X POST localhost:8000/api/v1/tiers -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"qa","requires_four_eyes":false,"position":3}'
```

- A name is lowercase letters, digits and dashes, 63 characters at most. It cannot be changed later.
- `position` only sets the display order.
- A tier an environment still uses cannot be deleted (`409 Tier in use`). Deleting a tier removes it from
  everyone's allowed tiers and detaches the variable sets attached to it.
- A new tier is in nobody's allowed tiers: grant it, or no one can apply there.

## Who wins: the instance or the space

Each person has **instance defaults** (role, allowed tiers, May destroy), and a **membership** in each
space they can reach, with the same three values.

**In a space, the membership replaces the defaults entirely.** The two are never added up.

| | Instance defaults | Membership in `payments` | In `payments` |
|---|---|---|---|
| Alice | approver, `{dev, staging, prod}` | reader, no tier | reads only |
| Bob | reader, no tier | approver, `{dev}` | confirms in dev |
| Carol | approver, `{dev}` | none | no access |
| Dan | admin, `{dev}` | none | full access, confirms in dev |

The first sign-in creates the account as `reader` with no tier, or as `admin` when it is the
[first administrator](installing.md). It also gives the new person a membership in every space that
exists at that moment, copied from those defaults.

!!! warning "Changing the defaults does not change the memberships"
    To raise or lower someone's rights in a space, change their membership in that space.

To change the defaults, or disable an account, open **Settings → Users** (instance admin), edit, then
save.

## Spaces

A **space** separates teams or projects. It holds the stacks, their environments and runs, the variable
sets, the secret sources and the worker pools. An instance starts with one space, `default`.

| Isolated in a space | Shared by the whole instance |
|---|---|
| stacks, environments, runs, state, rollouts | tiers |
| variable sets, secret sources | users and their defaults, service accounts |
| worker pools: their workers only take runs of their own space | the audit, for instance admins |
| [AWS profiles](cloud-credentials.md#aws-profiles-of-a-space), set by an instance admin; the graph and the queue: you only see your spaces | the OIDC issuer and its keys |

Two crossings are possible, both on purpose:

- a [dependency](dependencies-and-mocks.md) may link environments of two spaces, if its creator is at
  least `writer` in both;
- a [GitHub connection](connecting-github.md) may serve every space, or only one.

### Create a space

As an instance admin, open **Settings → Spaces** and click **New space**. Or use the API:

```bash
SPACE=$(curl -s -X POST localhost:8000/api/v1/spaces -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"payments","description":"Payments team"}' | jq -r .id)
```

You become `admin` of the space. Nobody else is a member yet, and it has no worker: give it a
[worker pool](workers-and-scaling.md#run-a-worker) before its first run. A space cannot be renamed or
deleted today.

### Add members

As an admin of the space, open **Settings → Space → Members**, choose the space, pick a person under
**Add a member** and click **Add to payments**. They start as `reader` with no tier: set their role,
tiers and May destroy, then save. Only an instance admin can pick a service account there.

With the API, the same call adds a member or updates one:

```bash
curl -s -X PUT localhost:8000/api/v1/spaces/$SPACE/members -H "$AUTH" \
  -H 'content-type: application/json' \
  -d '{"user_id":"'$USER_ID'","role":"approver","allowed_tiers":["dev","staging"],"can_destroy":false}'
curl -s -X DELETE localhost:8000/api/v1/spaces/$SPACE/members/$USER_ID -H "$AUTH"    # remove
```

Send all three values each time: one you leave out goes back to `reader`, no tier, or `false`.

## Service accounts

A **service account** is a user for a script or a CI job. It signs in with an API token.

1. As an instance admin, open **Settings → Service accounts**, click **New service account**, and choose
   a name and the role `reader` or `writer`.
2. Add it to each space it needs, under **Settings → Space → Members**. Without a membership it reaches
   nothing.
3. Open **Tokens…**, choose a name and **Expires in (days)** (1 to 365, 90 by default), and click
   **Create token**. The token (`stkd_…`) is shown once.

The same steps over the API are in [API: authentication](../api.md#authentication).

| To | Do |
|---|---|
| replace a token | create the new one, switch the script to it, then revoke the old one |
| stop one token | **Tokens… → Revoke…**: refused at once (`401`), for good |
| stop the account | **Disable…**: all its tokens are refused. **Enable** brings back those not expired |

A service account never confirms an apply or a destroy, runs a mutating command, approves a rollout or
supplies a [break-glass value](external-secrets.md#break-glass-override), whatever its role: those stay
a named person's decision. It has no notifications and cannot be mentioned in a comment.

## See also

- [Runs & approvals](runs-and-approvals.md#who-can-approve-can_apply) — the approval gate in detail
- [Comments, audit & shortcuts](collaborating.md#the-audit-page) — every change on this page is audited
- [Backup & restore](backup-restore.md) — moving a space's configuration
- [SPECS §2.4 and §23](../SPECS.md)
