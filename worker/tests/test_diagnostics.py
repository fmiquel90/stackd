from __future__ import annotations

import json
from dataclasses import replace

import pytest

from agent import __version__, diagnostics
from agent.config import Settings
from agent.diagnostics import collect
from agent.orphans import JOB_LABEL


def test_diagnostics_exposes_env_names_not_values(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DIAG_TEST_SECRET", "topsecret-value")
    bundle = collect(replace(Settings.from_env(), runner="local"))
    blob = json.dumps(bundle)

    assert "DIAG_TEST_SECRET" in bundle["env_var_names"]  # name is shown
    assert "topsecret-value" not in blob  # value is NEVER shown
    assert "recent_logs" in bundle and "disk" in bundle
    assert set(bundle["tools"]) == {"tofu", "terraform", "git"}
    assert bundle["agent_version"] == __version__


def test_the_docker_runner_asks_the_engine_not_a_cli(monkeypatch: pytest.MonkeyPatch) -> None:
    """The production worker image has neither docker, tofu nor terraform on its PATH."""

    class Engine:
        def __init__(self, docker_host: str | None, timeout: float) -> None:
            assert docker_host == "unix:///run/other.sock"  # STACKD_DOCKER_HOST

        def containers(self, label: str) -> list[dict[str, object]]:
            assert label == JOB_LABEL
            return [{"Names": ["/stackd-job-1"], "Status": "Up 3 seconds"}]

    ran: list[str] = []
    monkeypatch.setattr(diagnostics, "DockerEngine", Engine)
    monkeypatch.setattr(diagnostics, "_cmd", lambda args: ran.append(args[0]) or "v")
    images = {"opentofu:1.12.2": "ghcr.io/acme/tofu@sha256:" + "1" * 64}
    settings = replace(
        Settings.from_env(),
        runner="docker",
        runner_images=images,
        docker_host="unix:///run/other.sock",
    )
    bundle = collect(settings)
    assert bundle["job_containers"] == ["/stackd-job-1 Up 3 seconds"]
    assert bundle["tools"] == {"images": images, "git": "v"}
    assert ran == ["git"]


def test_an_unreachable_docker_engine_does_not_fail_the_bundle(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def refuse(*_: object, **__: object) -> None:
        raise ConnectionRefusedError("no docker.sock")

    monkeypatch.setattr(diagnostics, "DockerEngine", refuse)
    images = {"opentofu:1.12.2": "ghcr.io/acme/tofu@sha256:" + "1" * 64}
    bundle = collect(replace(Settings.from_env(), runner="docker", runner_images=images))
    assert bundle["job_containers"] == "<error: no docker.sock>"
