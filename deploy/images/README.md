# Runner images (OpenTofu / Terraform) and the on-demand worker images

Minimal, hardened images that carry **one IaC tool + git + jq**, built for Stackd's prod `docker`
runner, where the worker executes each job's commands (tofu and hooks) inside one of these
(SPECS §7.4). The dev worker image (`worker/Dockerfile.dev`) bundles OpenTofu and Terraform directly
for the `local` runner.

## What they follow

- **Multi-stage** — the download/verify tooling (`curl`, `unzip`, plus `cosign` or `gnupg`) lives in a
  throwaway `fetch` stage (Alpine); the runtime image (`debian:bookworm-slim`) carries only the tool
  binary + jq + git + ca-certificates + ssh client.
- **Pinned version** via `--build-arg` (`OPENTOFU_VERSION` / `TERRAFORM_VERSION`).
- **Signature-verified, then checksum-verified** — the published `SHA256SUMS` must carry the
  vendor's signature (OpenTofu: keyless Sigstore `cosign verify-blob`, certificate identity = the
  OpenTofu release workflow of that minor series; Terraform: HashiCorp's GPG key, pinned by its
  fingerprint), then the release zip is checked against it. `jq` is pinned and checksum-verified.
- **No entrypoint** — the worker names each command's program (`tofu …`, `sh -c <hook>`); the
  default `CMD` only prints the tool version.
- **Non-root** — runs as `runner` (uid 10001) in `/workspace`.
- **Multi-arch** — `TARGETARCH` (set by `docker buildx`) selects the `linux_amd64` / `linux_arm64`
  asset, so one command builds both (see the prerequisites below).

## Build

**For the host's architecture**: `task build-runner-images` builds both images and loads them as
`stackd/opentofu:1.12.2` and `stackd/terraform:1.14.9`. Tag them for your registry, then push them.

**For both architectures**, from the repository root. Docker's default builder usually can't do it:
create one, once. The host also needs emulation of the other architecture (Docker Desktop has it; on
Linux, see [Docker's guide](https://docs.docker.com/build/building/multi-platform/)). The result goes
straight to a registry (`--push`).

```bash
docker buildx create --name stackd --driver docker-container --use    # once

# OpenTofu (default)
docker buildx build -f deploy/images/opentofu.Dockerfile \
  --build-arg OPENTOFU_VERSION=1.12.2 --platform linux/amd64,linux/arm64 \
  -t registry.example.com/stackd/opentofu:1.12.2 --push .

# Terraform (BUSL ≥1.6 — opt-in; see PLAN §5)
docker buildx build -f deploy/images/terraform.Dockerfile \
  --build-arg TERRAFORM_VERSION=1.14.9 --platform linux/amd64,linux/arm64 \
  -t registry.example.com/stackd/terraform:1.14.9 --push .
```

## Use them from a worker

Push the image, then give the worker its **digest** — never a tag (a tag can be re-pointed; the
agent refuses to start on one):

```bash
STACKD_RUNNER=docker
STACKD_RUNNER_IMAGES='{"opentofu:1.12.2": "registry.example.com/stackd/opentofu@sha256:<digest>"}'
```

The worker declares the versions it holds images for; the API only hands it runs whose stack's
`tool_version` matches one (SPECS §7.4).

### From a private registry

The worker pulls a missing image through the Docker Engine API. To authenticate that pull, give it
a Docker client config file and point `STACKD_REGISTRY_AUTH_FILE` at it (mounted read-only):

```json
{
  "auths": {
    "registry.example.com:5000": {"auth": "<base64 of user:password>"},
    "https://index.docker.io/v1/": {"username": "me", "password": "<access token>"},
    "myregistry.azurecr.io": {"identitytoken": "<refresh token>"}
  }
}
```

The entry is picked by the image reference's registry host — the first path component when it has
a `.` or a `:` or is `localhost` (`registry.example.com:5000/stackd/opentofu@sha256:…`), else
Docker Hub (`docker.io`, `index.docker.io` and `https://index.docker.io/v1/` all match it) — and
sent as the `X-Registry-Auth` header of that pull only. No matching entry: an anonymous pull. The
file is re-read at each pull (a job refreshing a short-lived ECR/GAR token can rewrite it); a
missing or malformed file refuses to start the worker. The credential is never logged, is masked
out of pull errors, and never reaches a job container.

**Not supported:** credential helpers (`credsStore`, `credHelpers` — e.g. `docker-credential-ecr-login`,
Docker Desktop's store). Write the credential into `auths`, or pre-pull the images on the worker
host (`docker pull <ref>@sha256:…`), which the agent then finds locally.

## Sanity check

```bash
docker run --rm stackd/opentofu:1.12.2                    # → OpenTofu v1.12.2
docker run --rm stackd/terraform:1.14.9                     # → Terraform v1.14.9
docker run --rm stackd/opentofu:1.12.2 git --version
```

## On-demand worker images (`worker-fargate.Dockerfile`)

The images an [on-demand pool](../../docs/guide/on-demand-workers.md) launches on AWS (SPECS §7.6),
through `deploy/terraform/aws-ondemand-workers`. There is no Docker daemon there, so these are not
runner images: they carry the **agent and one IaC tool** together, and the agent runs every command
itself with the `isolated` runner (one fresh unprivileged uid per command, §7.4).

| | `--target fargate` (default) | `--target microvm` |
|---|---|---|
| Runs on | ECS Fargate | AWS Lambda MicroVMs, through `deploy/terraform/aws-microvm-worker-image` |
| Starts | the agent | the hooks server (`agent/microvm.py`, port 9000), which starts the agent on `/run` |
| Init | ECS `initProcessEnabled`, which the module sets | `tini`, in the image |

- **The tool** is OpenTofu (`TOOL=opentofu`, the default; `OPENTOFU_VERSION`) or Terraform
  (`TOOL=terraform`; `TERRAFORM_VERSION`, 1.14.9 by default — BUSL, opt-in, see PLAN §5). Each is
  fetched and verified **exactly as in `opentofu.Dockerfile` and `terraform.Dockerfile`** (signature
  of the checksum file, then the checksum); jq likewise. The agent's virtualenv is built as in
  `worker/Dockerfile` (same pinned Python and uv images — keep them in step).
- git, openssh-client and ca-certificates for the clone and `init`'s module downloads.
- `/etc/passwd` and `/etc/group` list the isolated uid range (`--build-arg
  ISOLATED_UID_RANGE`, default `20000-29999`, which must match `STACKD_ISOLATED_UID_RANGE` if you set
  it): no home, no shell. The runner needs no entry, but ssh refuses to run for a uid it cannot look
  up, so a deploy key would fail in `init` without them.
- Runs as **root** (the isolated runner hands files to each command's uid and takes them back), with
  `STACKD_RUNNER=isolated` and `STACKD_ONE_SHOT=true` as defaults: the agent refuses to start without
  a `STACKD_LAUNCH_TOKEN`, which the launcher passes per launch.
- The build context is the repository root; `worker-fargate.Dockerfile.dockerignore` keeps it to
  `worker/`'s agent and lock file.

```bash
# Fargate, OpenTofu
docker buildx build -f deploy/images/worker-fargate.Dockerfile \
  --build-arg OPENTOFU_VERSION=1.12.2 \
  --platform linux/amd64 -t <registry>/stackd/worker-fargate:1.12.2 --push .

# Lambda MicroVMs, OpenTofu
docker buildx build -f deploy/images/worker-fargate.Dockerfile --target microvm \
  --build-arg OPENTOFU_VERSION=1.12.2 \
  --platform linux/arm64 -t <registry>/stackd/worker-microvm:opentofu-1.12.2 --push .

# Lambda MicroVMs, Terraform 1.14 (BUSL — opt-in)
docker buildx build -f deploy/images/worker-fargate.Dockerfile --target microvm \
  --build-arg TOOL=terraform --build-arg TERRAFORM_VERSION=1.14.9 \
  --platform linux/arm64 -t <registry>/stackd/worker-microvm:terraform-1.14.9 --push .
```

Build it for the module's `cpu_architecture` (`linux/amd64` for `X86_64`, `linux/arm64` for
`ARM64`), push it, and give the module its digest. The on-demand pool's `tools` must name the baked
tool and version exactly (`{"opentofu": ["1.12.2"]}`, `{"terraform": ["1.14.9"]}`): a launch is
decided before the worker registers. CI builds them (no push) on every PR; `task
build-microvm-images` builds the two MicroVM ones locally.

```bash
docker run --rm <image> tofu version                 # → OpenTofu v1.12.2
docker run --rm <image> getent passwd 20000          # → stackd-20000:x:20000:20000::/nonexistent:…

# a MicroVM image, as Lambda checks it at build time (→ ok)
docker run -d --name microvm -p 9000:9000 <image>
curl -X POST http://127.0.0.1:9000/aws/lambda-microvms/runtime/v1/ready
```
