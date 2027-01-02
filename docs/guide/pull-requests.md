# Plans on pull requests

Open a pull request, and Stackd plans what it would change: a **proposed** run, that reads the state and
is never applied. Repositories reached through [the GitHub App](connecting-github.md) need nothing more.

## Which stacks are planned

Only the stacks the pull request concerns are planned: those with a changed file under their
`project_root` or matching their [trigger paths](stacks-and-environments.md#trigger-paths-code-shared-outside-the-project-root),
on each environment that tracks the pull request's base branch. A new commit stops the plans of the
previous one and starts its own; closing the pull request stops them too.

If GitHub does not let Stackd read the list of changed files (a token without pull request access, a deploy
key on a private repository, more than 3000 files), every stack of the repository is planned.

## What GitHub shows

A pull request gets:

- **one commit status**, `stackd/plan`. It turns green once every environment is planned, and red as soon
  as one plan fails;
- **one comment**, updated in place: a table with each environment's changes, or its error, and a link
  to its run. Environments without change are folded away, and those planned
  [without some secrets](#secrets) are marked.

!!! tip "Make the plan required to merge"
    Add `stackd/plan` to the required checks of the branch. It is also posted, green, on a pull request
    that concerns no stack. Stacks that reach GitHub with a **deploy key** cannot post it: don't require
    it on a repository that only has those.

## Secrets

A pull request's code runs inside tofu (`data "external"`, provisioners), and nobody has reviewed it yet. So its plans get **none of the environment's secrets**: no sensitive variable, of either kind, and no [external secret](external-secrets.md), not even fetched. There is no option to change that.

| A pull request's plan gets | It does not get |
|---|---|
| the cloud credentials of the **plan role** ([read-only by design](cloud-credentials.md)) | the apply role |
| a read-only state token | the sensitive variables |
| the repository credential, to clone and download the modules | the external secrets |

!!! warning "What its code can still reach"
    It can read the state, secrets a resource keeps there included, and use the plan role: keep that role
    read-only and away from secret stores. It also picks the module sources: keep the repository credential
    read-only ([Private repositories and private modules](stacks-and-environments.md#private-repositories-and-private-modules)).

A variable that needs a secret gets no value: tofu uses its default, or fails with `No value for required
variable`. For pull requests to plan, prefer credentials that need no static secret, such as the OIDC plan role.

Without its token, a provider such as GitHub or Datadog can fail, or not see what exists and plan to create
it again. So a plan that lacks secrets says so: in the status and the comment (`⚠ without 1 secret`), and on
the run's page, which names them. The status stays green when the plan passes, and red when it fails. Trust
the plan made **after the merge**, which gets the secrets: it is the one you confirm.

[Drift checks](drift.md) and [bulk plans](many-environments.md#bulk-plans) run code that is already on the
environment's branch: they keep the secrets.

## See also

- [Connecting GitHub](connecting-github.md) · [Runs & approvals](runs-and-approvals.md)
- [Variables & secrets](variables.md) · [Cloud credentials (OIDC)](cloud-credentials.md)
