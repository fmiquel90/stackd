"""The agent in a Lambda MicroVM (SPECS §7.6): the image hooks refuse a broken image, `/run` starts
one agent with the launcher's settings, and the MicroVM is terminated once the agent has exited."""

from __future__ import annotations

import json
import logging
import subprocess
import sys
import threading
from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest

from agent import microvm
from agent.microvm import Credentials, Hooks, Launch

ENVIRONMENT = {"STACKD_API_URL": "https://stackd.test", "STACKD_LAUNCH_TOKEN": "stkl_secret"}
LAUNCH = Launch("mvm-1", "eu-west-3", ENVIRONMENT)


def _run_body(microvm_id: str = "mvm-1", **payload: Any) -> bytes:
    payload = {"region": "eu-west-3", "environment": ENVIRONMENT, **payload}
    return json.dumps({"microvmId": microvm_id, "runHookPayload": json.dumps(payload)}).encode()


class Started:
    """Records the launches started, from their thread."""

    def __init__(self) -> None:
        self.launches: list[Launch] = []
        self.event = threading.Event()

    def __call__(self, launch: Launch) -> None:
        self.launches.append(launch)
        self.event.set()


# --- /ready and /validate -----------------------------------------------------------------------


@pytest.mark.parametrize("hook", ["ready", "validate"])
def test_image_hooks_answer_for_the_image(hook: str) -> None:
    assert Hooks(problem=lambda: None).handle(hook, b"")[0] == 200
    status, why = Hooks(problem=lambda: "the agent lacks CAP_SETUID").handle(hook, b"")
    # 503 would make Lambda retry until its timeout: a missing capability never comes back.
    assert status == 500 and "CAP_SETUID" in why


def test_an_image_needs_the_capabilities_and_a_tool(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(microvm.isolation, "privilege_problem", lambda _range: "no privileges")
    assert microvm.image_problem() == "no privileges"
    monkeypatch.setattr(microvm.isolation, "privilege_problem", lambda _range: None)
    monkeypatch.setattr(microvm.tools, "probe_local", dict)
    assert "OpenTofu or Terraform" in (microvm.image_problem() or "")
    monkeypatch.setattr(microvm.tools, "probe_local", lambda: {"terraform": ["1.14.9"]})
    assert microvm.image_problem() is None


# --- /run ---------------------------------------------------------------------------------------


def test_run_starts_one_agent_only() -> None:
    started = Started()
    hooks = Hooks(start=started)
    assert hooks.handle("run", _run_body())[0] == 200
    assert started.event.wait(5)
    assert hooks.handle("run", _run_body())[0] == 200  # Lambda repeating the hook
    assert hooks.handle("run", _run_body("mvm-other"))[0] == 409  # a job's command, say
    assert started.launches == [LAUNCH]


def test_run_without_a_payload_starts_nothing_and_leaves_run_open() -> None:
    started = Started()
    hooks = Hooks(start=started)
    assert hooks.handle("run", b'{"microvmId": "mvm-0"}')[0] == 200
    assert started.launches == []
    assert hooks.handle("run", _run_body())[0] == 200
    assert started.event.wait(5)


@pytest.mark.parametrize(
    "body",
    [
        b"",
        b"[]",
        b"{}",
        b'{"microvmId": ""}',
        b'{"microvmId": "mvm-1", "runHookPayload": "stkl_secret"}',
        b'{"microvmId": "mvm-1", "runHookPayload": {"region": "eu-west-3"}}',
        _run_body(region="evil.example.com/"),
        _run_body(environment=["stkl_secret"]),
        _run_body(environment={"PATH": "stkl_secret"}),
        _run_body(environment={"STACKD_LAUNCH_TOKEN": 1}),
    ],
)
def test_a_bad_run_body_is_refused_without_quoting_it(
    body: bytes, caplog: pytest.LogCaptureFixture
) -> None:
    started = Started()
    with caplog.at_level(logging.INFO):
        status, why = Hooks(start=started).handle("run", body)
    assert status == 400 and started.launches == []
    assert "stkl_secret" not in why + caplog.text


def test_run_never_logs_the_launch_token(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.INFO):
        Hooks(start=Started()).handle("run", _run_body())
    assert "launch received" in caplog.text
    assert not any("stkl_secret" in str(r.__dict__) for r in caplog.records)


# --- over HTTP ----------------------------------------------------------------------------------


@pytest.fixture
def served() -> Iterator[tuple[str, Started]]:
    started = Started()
    server = microvm.make_server(Hooks(start=started, problem=lambda: None), ("127.0.0.1", 0))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", started
    server.shutdown()
    server.server_close()


def test_the_hooks_over_http(served: tuple[str, Started]) -> None:
    base, started = served
    hooks = f"{base}/aws/lambda-microvms/runtime/v1"
    with httpx.Client(trust_env=False) as client:
        assert client.post(f"{hooks}/ready").status_code == 200
        assert client.post(f"{hooks}/suspend").status_code == 404
        assert client.post(f"{base}/run", content=_run_body()).status_code == 404
        assert client.post(f"{hooks}/run", content=b"x" * 70_000).status_code == 413
        assert started.launches == []
        assert client.post(f"{hooks}/run", content=_run_body()).status_code == 200
    assert started.event.wait(5)


# --- the agent, then the end of the MicroVM -----------------------------------------------------


@pytest.mark.parametrize("outcome", [0, 1, OSError("no memory")])
def test_the_microvm_ends_with_its_agent(
    outcome: int | OSError, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[list[str], dict[str, str] | None]] = []

    def run(argv: list[str], env: dict[str, str] | None = None) -> Any:
        calls.append((argv, env))
        if argv[2] == "agent.main" and isinstance(outcome, OSError):
            raise outcome
        return subprocess.CompletedProcess(argv, outcome)

    monkeypatch.setattr(microvm.subprocess, "run", run)
    microvm.run_agent(LAUNCH)
    (agent, agent_env), (end, end_env) = calls
    assert agent == [sys.executable, "-m", "agent.main"]
    assert agent_env is not None and ENVIRONMENT.items() <= agent_env.items()
    assert end == [sys.executable, "-m", "agent.microvm", "terminate", "eu-west-3", "mvm-1"]
    assert end_env is None  # the launch token goes to the agent alone


@pytest.mark.parametrize(
    ("microvm_id", "signature"),
    [
        ("mvm-0123abc", "c633e766912d3b0ebe16f1ce30b76c35952b79bf6de8d6ad31cebea3f161fe81"),
        # An identifier to encode: SigV4 signs the path encoded twice.
        (
            "arn:aws:lambda:eu-west-3:123456789012:microvm:mvm-1",
            "912f38a4181250dfeae00f33d703cee200f57ca8b502bca604d898714c875331",
        ),
    ],
)
def test_terminate_is_signed_as_botocore_does(microvm_id: str, signature: str) -> None:
    """Expected values: botocore's SigV4Auth on the same request, credentials and date."""
    request = microvm.terminate_request(
        "eu-west-3",
        microvm_id,
        Credentials("AKIDEXAMPLE", "secret/KEY", "session-token"),
        datetime(2026, 12, 31, 10, tzinfo=UTC),
    )
    assert request.method == "DELETE" and request.url.host == "lambda.eu-west-3.amazonaws.com"
    assert request.headers["authorization"].endswith(f"Signature={signature}")


def _aws(answers: list[int]) -> tuple[Callable[[httpx.Request], httpx.Response], list[str]]:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "169.254.169.254":
            if request.method == "PUT":
                return httpx.Response(200, text="imds-token")
            assert request.headers["x-aws-ec2-metadata-token"] == "imds-token"
            creds = {"AccessKeyId": "AKID", "SecretAccessKey": "s3cr3t", "Token": "session"}
            return httpx.Response(200, json=creds)
        seen.append(f"{request.method} {request.url.path}")
        return httpx.Response(answers.pop(0))

    return handler, seen


def test_terminate_retries_then_succeeds() -> None:
    handler, seen = _aws([500, 429, 200])
    slept: list[float] = []
    client = httpx.Client(transport=httpx.MockTransport(handler))
    assert microvm.terminate("eu-west-3", "mvm-1", client=client, sleep=slept.append)
    assert seen == ["DELETE /2025-09-09/microvms/mvm-1"] * 3
    assert slept == [2, 4]


def test_a_failed_terminate_is_logged_without_credentials(
    caplog: pytest.LogCaptureFixture,
) -> None:
    handler, _ = _aws([403] * microvm.TERMINATE_ATTEMPTS)
    client = httpx.Client(transport=httpx.MockTransport(handler))
    assert not microvm.terminate("eu-west-3", "mvm-1", client=client, sleep=lambda _s: None)
    (record,) = [r for r in caplog.records if r.name == "stackd.microvm"]
    assert record.__dict__["error"] == "HTTP 403"
    assert "s3cr3t" not in str(record.__dict__)
