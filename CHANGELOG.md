# Changelog

What changes for the people who run or use Stackd, newest first. One version covers the API, the
worker, the front and the images. Each entry opens the notes of its
[GitHub release](https://github.com/fmiquel90/stackd/releases); a pre-release (`X.Y.Z-rc.N`) shows
the entry of the version it prepares.

Before `1.0.0`, a minor version may change the configuration or the API: read **Upgrading** first.

## 0.1.0

The first published version: until now, Stackd had to be built from the repository.

### What you can do

- **Review every change.** A run plans, waits for a human, then applies exactly the plan that was
  reviewed. Tiers decide who may approve, and can require a second person.
- **Plan pull requests** (GitHub): one comment and one status per pull request, for the environments
  the change touches.
- **Import an existing repository**: stacks and environments are detected from the backend and
  variable files, several at once, and the state can stay where it is.
- **Work on many environments**: bulk plans with a report sorted by what needs attention,
  environment clones, and rollouts of a whole dependency graph under one approval.
- **Chain environments**: the outputs of one feed the next, which re-plans when they change.
- **Use short-lived AWS credentials** through OIDC, with one role to plan and another to apply.
- **Detect drift** with scheduled read-only plans.
- **Audit** who triggered, approved and applied what.
- **Separate teams** with spaces, each with its own members and workers.

### Known limits

- Google is the only sign-in in production, and AWS the only cloud with built-in OIDC credentials.
- Pull request comments and statuses are for GitHub. GitHub Enterprise Server is supported but has
  not been tested against a real server.
- The reference deployment is a single host with Docker Compose. There is no Helm chart.
- The Terraform modules for workers on AWS (`deploy/terraform`) are tested with a mocked provider
  only: try them on a test account first.
- No Terraform runner image is published, because of its license (BUSL):
  [build it](https://github.com/fmiquel90/stackd/blob/main/deploy/images/README.md) if you use
  Terraform rather than OpenTofu.

### Upgrading

Coming from a build of `main`, read
[Notes for some upgrades](https://fmiquel90.github.io/stackd/guide/installing/#notes-for-some-upgrades).
