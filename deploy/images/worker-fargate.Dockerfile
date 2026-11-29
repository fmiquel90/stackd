# syntax=docker/dockerfile:1.7
#
# On-demand worker image for AWS Fargate (SPECS §7.6, docs/guide/on-demand-workers.md): the agent
# and OpenTofu in one image, run by the `isolated` runner (§7.4) — Fargate has no Docker daemon, so
# every tofu command and hook runs here, as a fresh unprivileged uid. One task = one launch = one
# job (STACKD_ONE_SHOT), started by deploy/terraform/aws-ondemand-workers.
#
#   docker buildx build -f deploy/images/worker-fargate.Dockerfile \
#     --build-arg OPENTOFU_VERSION=1.12.2 \
#     --platform linux/amd64,linux/arm64 -t stackd/worker-fargate:1.12.2 .
#
# Build context: the repository root (worker-fargate.Dockerfile.dockerignore keeps it to the agent).
# The pool's `tools` must name exactly the OpenTofu version baked in here.
ARG PYTHON_IMAGE=python:3.13.18-slim-trixie@sha256:09a17cad02668ae61ece136b4fd36ac3849e14f670ebedb637ea3e15580525bc
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.11.32@sha256:df4cae8f3a96d175e2e5f992e597550000edbe78fdc2594d5cd8de1a217f504c
ARG OPENTOFU_VERSION=1.12.2
ARG COSIGN_VERSION=v2.4.1
ARG JQ_VERSION=1.7.1

FROM ${UV_IMAGE} AS uv
FROM ghcr.io/sigstore/cosign/cosign:${COSIGN_VERSION} AS cosign

# --- fetch + verify OpenTofu and jq (throwaway), exactly as deploy/images/opentofu.Dockerfile ---
FROM alpine:3.20 AS fetch
ARG OPENTOFU_VERSION
ARG JQ_VERSION
ARG TARGETARCH
RUN apk add --no-cache curl unzip
COPY --from=cosign /ko-app/cosign /usr/local/bin/cosign
WORKDIR /tmp
RUN set -eux; \
    base="https://github.com/opentofu/opentofu/releases/download/v${OPENTOFU_VERSION}"; \
    sums="tofu_${OPENTOFU_VERSION}_SHA256SUMS"; \
    asset="tofu_${OPENTOFU_VERSION}_linux_${TARGETARCH}.zip"; \
    for f in "${asset}" "${sums}" "${sums}.sig" "${sums}.pem"; do \
      curl -fsSL "${base}/${f}" -o "${f}"; \
    done; \
    series="$(echo "${OPENTOFU_VERSION}" | cut -d. -f1,2)"; \
    cosign verify-blob \
      --certificate-identity "https://github.com/opentofu/opentofu/.github/workflows/release.yml@refs/heads/v${series}" \
      --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
      --signature "${sums}.sig" --certificate "${sums}.pem" "${sums}"; \
    grep "  ${asset}\$" "${sums}" | sha256sum -c -; \
    unzip "${asset}" tofu -d /out; \
    /out/tofu version; \
    jq="jq-linux-${TARGETARCH}"; \
    jqbase="https://github.com/jqlang/jq/releases/download/jq-${JQ_VERSION}"; \
    curl -fsSL "${jqbase}/${jq}" -o "${jq}"; \
    curl -fsSL "${jqbase}/sha256sum.txt" -o jq.sha256; \
    grep " ${jq}\$" jq.sha256 | sha256sum -c -; \
    install -m 0755 "${jq}" /out/jq

# --- the agent's virtualenv, as worker/Dockerfile ---
FROM ${PYTHON_IMAGE} AS build
COPY --from=uv /uv /bin/uv
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/opt/venv
WORKDIR /app
COPY worker/pyproject.toml worker/uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-install-project
COPY worker/agent ./agent
RUN /opt/venv/bin/python -m compileall -q agent

# --- runtime ---
FROM ${PYTHON_IMAGE} AS runtime
ARG OPENTOFU_VERSION
# Must match STACKD_ISOLATED_UID_RANGE when that is set (default 20000-29999).
ARG ISOLATED_UID_RANGE=20000-29999
LABEL org.opencontainers.image.title="stackd-worker-fargate" \
      org.opencontainers.image.description="Stackd one-shot worker for AWS Fargate (isolated runner, OpenTofu ${OPENTOFU_VERSION})" \
      org.opencontainers.image.version="${OPENTOFU_VERSION}" \
      org.opencontainers.image.source="https://github.com/fmiquel90/stackd"

# git + openssh-client (the agent's clone, init's module downloads), ca-certificates. safe.directory
# is system config: the checkout changes owner between commands (git ignores -c for it).
# The isolated uids get passwd/group entries (no home, no shell): the runner itself needs none,
# but ssh refuses to run for a uid it cannot look up, so a deploy key would fail in `init`.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends git openssh-client ca-certificates; \
    rm -rf /var/lib/apt/lists/*; \
    git config --system --add safe.directory '*'; \
    first="${ISOLATED_UID_RANGE%-*}"; last="${ISOLATED_UID_RANGE#*-}"; \
    awk -v f="$first" -v l="$last" \
      'BEGIN { for (i = f; i <= l; i++) printf "stackd-%d:x:%d:%d::/nonexistent:/usr/sbin/nologin\n", i, i, i }' \
      >> /etc/passwd; \
    awk -v f="$first" -v l="$last" \
      'BEGIN { for (i = f; i <= l; i++) printf "stackd-%d:x:%d:\n", i, i }' \
      >> /etc/group; \
    mkdir -p /var/lib/stackd/workspaces

COPY --from=fetch /out/tofu /out/jq /usr/local/bin/
COPY --from=build /opt/venv /opt/venv
COPY --from=build /app /app

# Root on purpose: the isolated runner hands each command's files to its uid and takes them back
# (CHOWN, DAC_OVERRIDE, FOWNER, KILL, SETGID, SETUID). Run it under an init (ECS
# `initProcessEnabled`). STACKD_LAUNCH_TOKEN and STACKD_API_URL come from the task.
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONPATH=/app \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    STACKD_RUNNER=isolated \
    STACKD_ONE_SHOT=true \
    STACKD_WORKSPACE_ROOT=/var/lib/stackd/workspaces

USER root
WORKDIR /app
CMD ["python", "-m", "agent.main"]
