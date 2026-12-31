# Connecting GitHub

Connect a GitHub account once, and import the stacks its repositories already hold. There is no token to
create, paste or rotate.

## Connect the account

You need to be a Stackd **admin**, and an **owner** of the GitHub organization (or its account's holder).

1. On the overview, click **Import from GitHub**.
2. Type the organization's name, choose the space that may use it, and click **Connect GitHub**.
3. GitHub shows the App it is about to create. Confirm.
4. GitHub asks where to install it. Pick **Only select repositories**, choose them, and install.

You are back in Stackd, on the import page. The connection is listed under **Settings → GitHub**, where
an admin can change the space it serves, check its installation, disconnect it, or replace an App that was
[deleted on GitHub](#the-app-was-removed-on-github).

The App belongs to **your** account, and only that account can install it. It can read code, and write
commit statuses and pull request comments. It cannot push.

!!! note "Someone else owns the organization"
    If GitHub says that an owner must approve the installation, wait for them, then click **Check
    installation** under **Settings → GitHub**.

!!! note "Instance GitHub cannot reach"
    Without a public `https` URL (a laptop, a private network), GitHub cannot send events. Stackd then
    looks for new commits itself, every 15 minutes. Pull requests do not get a plan.

## Import stacks

1. Choose a repository and a branch, then click **Find its stacks**.
2. Tick the stacks to import. Nothing is ticked for you: start with one or two.
3. Check each environment's **tier**: it decides [who may apply](access.md#tiers). Stackd suggests one when the name is
   clear (`prod-eu` → `prod`); an environment left on *Do not import* is not created.
4. Click **Create**.

Stackd reads the repository without running anything in it:

| It looks for | It proposes |
|---|---|
| a folder whose code declares a `backend` | a stack |
| a backend file, `prod.config` or `prod.tfbackend` | the environment `prod` |
| the tfvars of the same name, `prod.tfvars` | that environment's variable file |
| `.terraform-version`, `.opentofu-version`, `.tool-versions` | the tool and its version |
| modules used from elsewhere in the repository | the stack's trigger paths |
| modules from another repository of the account | the stack's private module repositories |

The files may also sit in folders: `backend/prod.config` with `vars/prod.tfvars`, or
`environments/prod/`. A stack laid out otherwise can still be [created by hand](stacks-and-environments.md).

**Nothing changes in your infrastructure.** The state stays in the backend it is in today, no run starts,
and autodeploy is off.

## First plan

1. Give each environment its [cloud credentials](cloud-credentials.md). They must also reach the backend's
   bucket.
2. Click **Plan**. A plan with **no change** proves the import is right.
3. A plan that changes something shows drift, or a variable your previous pipeline passed another way:
   find out which before you apply.

Stop applying these stacks from anywhere else once Stackd runs them.

## Private modules

`init` can read the stack's own repository. For modules in other private repositories of the same account:

1. grant them to the App on GitHub (**Settings → GitHub → Choose the repositories**);
2. list them in the stack's **Settings → General → Private module repositories**. The import does it for
   the ones it finds.

## Move an existing stack to the App

In the stack's **Settings → General**, set **Repository authentication** to **GitHub App** and save. The
stored token is deleted. If the repository had its own Stackd webhook, delete it on GitHub: its deliveries
are refused from then on.

## When it fails

| The run says | Do |
|---|---|
| `github_app:app_not_installed` | install the App on the account (**Settings → GitHub**) |
| `github_app:repository_not_granted` | add the repository, or one of its module repositories, to the App on GitHub |
| `github_app:app_refused` | GitHub refuses the App: see [The App was removed on GitHub](#the-app-was-removed-on-github) |
| `github_app:app_missing` | no connection serves this account in this space: connect it, or change its space |

While GitHub itself is down, runs wait in the queue and start again by themselves.

### The App was removed on GitHub

| On GitHub, the App is | Do (admin, **Settings → GitHub**) |
|---|---|
| uninstalled or suspended | install it again, or lift the suspension, on GitHub, then click **Check installation** |
| deleted, or its key leaked | replace it, as below |

To replace the App:

1. Click **Replace App…** on the connection, choose the account type, then **Create the new App on GitHub**.
2. Confirm on GitHub, and install the new App on the **same repositories**. A repository left out fails its
   runs with `github_app:repository_not_granted`.

The new App must belong to the same account. The stacks stay connected: there is nothing to change on them.
Over the API, send the connection's id as `replace_app_id` to `POST /api/v1/github/apps/registration`.

## See also

- [Stacks & environments](stacks-and-environments.md) · [Cloud credentials (OIDC)](cloud-credentials.md)
- [Roles, tiers & spaces](access.md) — who may import, and what a tier decides
