# syntax=docker/dockerfile:1
# Test-only stand-in for a runner image (tests/test_docker_job.py): alpine (sh) + a checksum-verified
# tofu. The production images are deploy/images/*.Dockerfile.
#   docker build -f tests/docker/tofu-test.Dockerfile -t stackd-test/tofu:1.12.2 tests/docker
FROM alpine:3.20
ARG OPENTOFU_VERSION=1.12.2
ARG TARGETARCH=amd64
RUN set -eux; \
    base="https://github.com/opentofu/opentofu/releases/download/v${OPENTOFU_VERSION}"; \
    asset="tofu_${OPENTOFU_VERSION}_linux_${TARGETARCH}.zip"; \
    cd /tmp; \
    # GitHub refuses a download now and then (403, 5xx), and busybox wget does not retry.
    for f in "${asset}" "tofu_${OPENTOFU_VERSION}_SHA256SUMS"; do \
      for wait in 2 5 10 20 fail; do \
        wget -q -O "${f}" "${base}/${f}" && break; \
        [ "${wait}" != fail ] || exit 1; \
        sleep "${wait}"; \
      done; \
    done; \
    grep "  ${asset}\$" "tofu_${OPENTOFU_VERSION}_SHA256SUMS" | sha256sum -c -; \
    unzip -q "${asset}" tofu -d /usr/local/bin; \
    rm -f /tmp/*
