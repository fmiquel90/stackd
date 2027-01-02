# Migrating a large repository

You have one repository with tens of stacks, a state for each environment, and a pipeline or people who
apply by hand. This page brings it under Stackd in waves, with no change to your infrastructure and a way
back at every step. For one or two stacks, [Connecting GitHub](connecting-github.md) is enough.

Your states stay where they are. Moving them into Stackd is possible later, environment by environment
([Path 2](importing-existing-state.md#path-2-adopt-stackd-managed-state-managed_state-true)), and is not
needed to get plans, approvals and audit.

| Step | You end up with |
|---|---|
| [1. Prepare](#1-prepare) | a space, its people, its cloud roles and enough workers |
| [2. Pilot](#2-pilot-two-stacks) | two stacks applied from Stackd |
| [3. Import the rest](#3-import-the-rest) | every stack known to Stackd, none applied |
| [4. Prove it](#4-prove-the-import-with-a-bulk-plan) | the list of what does not plan clean, and why |
| [5. Switch over](#5-switch-over-in-waves) | one pipeline that applies: Stackd |

## 1. Prepare

**Decide who applies where.** A [tier](access.md#tiers) is a right to apply. If `dev`, `staging` and `prod`
are not enough — production handled by another team, say — create the tiers before you import: each
environment gets its tier during the import.

**One space or several?** A [space](access.md#spaces) separates teams: its members, worker pools, AWS
profiles and variable sets. Start with one space if the same people look after the whole repository. A stack
stays in the space it was created in.

**Declare the AWS profiles once.** Code written for people usually names its profiles. Declare the same names
in the space, and every environment gets them: see
[AWS profiles of a space](cloud-credentials.md#aws-profiles-of-a-space). Check two points:

- the plan roles can read the state, and write its lock file if the backend uses `use_lockfile`;
- the trust policy of each production role accepts production runs only.

**Size the workers.** Each environment runs one job at a time, and a worker runs one job at a time by default.
Count:

> environments × duration of a plan ÷ jobs at once = duration of a full plan

200 environments at 2 minutes each take about 40 minutes with 10 jobs at once. Two settings matter at this size:

- the [provider plugin cache](worker-settings.md#provider-plugin-cache), with committed
  `.terraform.lock.hcl` files: without it every job downloads its providers again;
- `STACKD_MAX_CONCURRENT_JOBS`, to run several jobs on one host. See
  [Workers & scaling](workers-and-scaling.md#scale).

## 2. Pilot: two stacks

Pick a stack that changes often and can break without harm, and one that others read through
`terraform_remote_state`.

1. On the overview, click **Import from GitHub**, choose the repository, then tick these two stacks. Check
   each environment's tier.
2. Click **Plan** on each environment. **No change** proves that Stackd reads the right state, with the right
   variables and the right roles.
3. Make a small real change through a pull request: read [the plan it gets](pull-requests.md), merge, then
   confirm the apply.
4. Stop applying these two stacks anywhere else.

![The import page, with the stacks found in the repository](../showcase/screens/12-import-from-github.png)

!!! tip "A plan that changes something"
    Compare with a plan from your current pipeline, on the same commit. The same changes: it is drift, or code
    that was never applied. Different changes: a variable, a tool version or a role is missing in Stackd. See
    [what usually differs](#what-usually-differs).

## 3. Import the rest

Open **Import from GitHub** again. Stacks already imported are marked, and cannot be ticked twice. An import
takes up to 100 stacks; do another for the rest. Importing starts no run and leaves autodeploy off.

!!! warning "From here on, a push plans"
    Once a stack is imported, a push to the branch it tracks plans every environment it concerns. A change in a
    shared module can therefore start a run on many environments, each waiting for someone. Nothing is
    applied without a confirmation: discard the ones you do not need.

Repositories that are not on GitHub, or laid out in another way, can be created over the API: see
[Defining a stack](stacks-and-environments.md#defining-a-stack) and
[keeping your backend](importing-existing-state.md#path-1-keep-your-backend-managed_state-false).

## 4. Prove the import with a bulk plan

A [bulk plan](many-environments.md#bulk-plans) plans everything once, read-only, and sorts the result.

1. On the overview, filter on a tier. Start with `dev`.
2. Click **Plan these N environments…**, then confirm.
3. Work through the report:
    - **Failed**: fix the cause, then plan the failed ones again. One cause often explains many lines: a
      missing role, a private module, a tool version no worker has;
    - **To review**: real drift, or a missing setting. Destructions come first;
    - **Unchanged**: the import is proven. These environments can switch over.
4. Do the same for the other tiers.

![The report of a bulk plan](../showcase/screens/15-bulk-plan.png)

### What usually differs

| You see | Likely cause | Do |
|---|---|---|
| `failed to get shared config profile` | the code names an AWS profile Stackd does not know | [declare it in the space](cloud-credentials.md#aws-profiles-of-a-space) |
| `AccessDenied` on the state bucket | the plan role cannot read the state, or write its lock | [the state backend identity](cloud-credentials.md#the-state-backend-identity) |
| `No value for required variable` | the old pipeline passed it with `-var` or `TF_VAR_…` | add it to the environment, or to a [variable set](variables.md#variable-sets) when many need it |
| every value looks like another environment's | the wrong tfvars file | the environment's [variable files](variables.md#the-repos-own-tfvars-files) |
| a module cannot be downloaded | it is in another private repository | [Private modules](connecting-github.md#private-modules) |
| the run stays queued, `no worker matches this run's labels` | no worker of the space has the stack's tool version, or the environment's labels | [Runners](worker-settings.md#runners), [labels](workers-and-scaling.md#dedicate-a-pool-with-labels) |
| everything would be created | the wrong backend settings: the state read is empty | the environment's `backend_config_file`. **Do not apply** |

## 5. Switch over in waves

Switch one tier at a time, or one team at a time. For each wave:

1. check that its environments were **Unchanged**, or that you know why not;
2. remove its stacks from the old pipeline **first**;
3. tell the people concerned, and take away the rights they used to apply by hand, except for emergencies;
4. apply the next changes from Stackd.

Until then, both can coexist: they share the state and its lock. If someone applies outside Stackd, the
environment shows [`⇄ CHANGED OUTSIDE`](importing-existing-state.md#changes-made-outside-stackd) from its next
plan on.

**Going back** is turning the old pipeline on again. The state never moved, and Stackd wrote nothing in your
repository.

## Once everything runs in Stackd

- **Require the plan on pull requests**: add `stackd/plan` to the required checks
  ([how](pull-requests.md#what-github-shows)).
- **Leave [drift detection](drift.md) on.** It starts on an environment after its first apply from Stackd, then
  plans it every 6 h, after everyone else's runs. Until that first apply, use bulk plans to look for drift.
  On a large repository, check that the workers get through a full round in that time, or lengthen
  `STACKD_DRIFT_INTERVAL_SECONDS`.
- **Declare dependencies where the order matters.** `terraform_remote_state` keeps working unchanged, but
  Stackd does not know about it: only a [dependency](dependencies-and-mocks.md) plans the downstream
  environment after an apply.
- **Turn autodeploy on** for `dev` only, once its plans hold no surprise.
- **After a shared change** — a module, a provider version — run a bulk plan before you apply anything.

## See also

- [Connecting GitHub](connecting-github.md) · [Importing an existing stack](importing-existing-state.md)
- [Cloud credentials (OIDC)](cloud-credentials.md) · [Workers & scaling](workers-and-scaling.md)
- [Exit & data portability](leaving.md) — what to do if you leave Stackd
