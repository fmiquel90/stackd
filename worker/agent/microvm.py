"""The agent inside an AWS Lambda MicroVM (SPECS §7.6, `compute = "lambda_microvm"`).

A MicroVM is restored from a snapshot taken at image build, with this process already running:
nothing starts at launch time by itself. Lambda calls **lifecycle hooks** over HTTP instead, and
this module answers them, then starts the ordinary one-shot agent:

- `/ready` and `/validate` (image build): the image holds a tool and the `isolated` runner has the
  capabilities it needs, so a broken image fails its build rather than a job;
- `/run` (launch): its payload carries the agent's settings, launch token included. The agent runs
  as a **new process** (`python -m agent.main`): what this one holds in memory is shared by every
  MicroVM of the image, random generators' state included.

When the agent exits — whatever its code — the MicroVM is terminated with `TerminateMicrovm`:
nothing documents that it stops with its main process, and it is billed until it does. The
launcher's `MaximumDurationInSeconds` is the backstop.

The hooks port is reachable by the job's commands (same network namespace). They can't start a
second agent: `/run` is taken once, and they only exist after it.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import quote

import httpx

from agent import isolation, tools
from agent.logging import get_logger, setup as setup_logging

log = get_logger("stackd.microvm")

HOOKS_PORT = 9000  # the image module's `hooks.port`
HOOKS_PATH = "/aws/lambda-microvms/runtime/v1/"
_MAX_BODY_BYTES = 64 * 1024  # runHookPayload is at most 4,096 characters
_SETTING = re.compile(r"^STACKD_[A-Z0-9_]+$")
_REGION = re.compile(r"^[a-z]{2}(-[a-z]+)+-\d+$")

IMDS = "http://169.254.169.254/latest"
TERMINATE_ATTEMPTS = 8


class BadPayload(ValueError):
    """What `/run` carries is not what the launcher sends. Its content is never in the message."""


@dataclass(frozen=True)
class Launch:
    microvm_id: str
    region: str
    environment: dict[str, str]


def parse_run(body: bytes) -> tuple[str, Launch | None]:
    """`/run`'s body: {"microvmId", "runHookPayload"} → the MicroVM's id, and its launch (None
    without a payload: a MicroVM nobody launched for a job, as a test run of the image)."""
    try:
        envelope = json.loads(body)
        microvm_id = envelope["microvmId"]
        raw = envelope.get("runHookPayload")
    except (ValueError, KeyError, TypeError, AttributeError):
        raise BadPayload("the /run body is not a MicroVM hook envelope") from None
    if not isinstance(microvm_id, str) or not microvm_id:
        raise BadPayload("microvmId must be a non-empty string")
    if not raw:
        return microvm_id, None
    try:
        payload = json.loads(raw)
        region, environment = payload["region"], payload["environment"]
    except (ValueError, KeyError, TypeError):
        raise BadPayload('runHookPayload must be {"region", "environment"}') from None
    if not isinstance(region, str) or not _REGION.match(region):
        raise BadPayload("region is not an AWS region")
    # Agent settings only: never PATH, a proxy or a Python variable.
    if not isinstance(environment, dict) or not all(
        _SETTING.match(k) and isinstance(v, str) for k, v in environment.items()
    ):
        raise BadPayload("environment must map STACKD_* settings to strings")
    return microvm_id, Launch(microvm_id, region, environment)


def image_problem() -> str | None:
    """Why this image can't run a job, or None."""
    problem = isolation.privilege_problem(
        isolation.parse_uid_range(os.environ.get("STACKD_ISOLATED_UID_RANGE", ""))
    )
    if problem:
        return problem
    if not tools.probe_local():
        return "no OpenTofu or Terraform binary on PATH"
    return None


def run_agent(launch: Launch) -> None:
    """Run the one-shot agent to its end, then terminate the MicroVM. Both are new processes: see
    the module's docstring, and TLS libraries keep their random state in the process too."""
    try:
        code = subprocess.run(
            [sys.executable, "-m", "agent.main"], env={**os.environ, **launch.environment}
        ).returncode
        log.info("agent exited", extra={"event": "microvm.agent_exited", "exit_code": code})
    except OSError:
        log.exception("agent not started", extra={"event": "microvm.agent_error"})
    finally:
        subprocess.run(
            [sys.executable, "-m", "agent.microvm", "terminate", launch.region, launch.microvm_id]
        )


class Hooks:
    """The hooks' answers, HTTP apart. `start` runs the launch, on its own thread."""

    def __init__(
        self,
        start: Callable[[Launch], None] = run_agent,
        problem: Callable[[], str | None] = image_problem,
    ) -> None:
        self._start = start
        self._problem = problem
        self._lock = threading.Lock()
        self._running: str | None = None

    def handle(self, hook: str, body: bytes) -> tuple[int, str]:
        if hook in ("ready", "validate"):
            problem = self._problem()
            if problem:
                log.error(problem, extra={"event": "microvm.image_refused", "hook": hook})
                return 500, problem  # not 503: Lambda would retry until its timeout
            return 200, "ok"
        if hook == "run":
            return self._run(body)
        return 404, "unknown hook"

    def _run(self, body: bytes) -> tuple[int, str]:
        try:
            microvm_id, launch = parse_run(body)
        except BadPayload as exc:
            log.error(str(exc), extra={"event": "microvm.run_refused"})
            return 400, str(exc)
        with self._lock:
            if self._running is not None:
                # Lambda may repeat a hook: the same MicroVM's is already served.
                return (200, "ok") if self._running == microvm_id else (409, "already running")
            if launch is None:
                log.info("run without a launch", extra={"event": "microvm.no_launch"})
                return 200, "ok"
            self._running = microvm_id
        log.info("launch received", extra={"event": "microvm.run", "microvm_id": microvm_id})
        threading.Thread(target=self._start, args=(launch,), name="launch").start()
        return 200, "ok"


def make_server(hooks: Hooks, address: tuple[str, int]) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        timeout = 30

        def do_POST(self) -> None:  # noqa: N802 (http.server's name)
            length = self.headers.get("content-length", "0")
            if not length.isdigit() or int(length) > _MAX_BODY_BYTES:
                self._answer(413, "body too large")
                return
            body = self.rfile.read(int(length))
            if not self.path.startswith(HOOKS_PATH):
                self._answer(404, "not found")
                return
            self._answer(*hooks.handle(self.path.removeprefix(HOOKS_PATH), body))

        def _answer(self, status: int, text: str) -> None:
            data = text.encode()
            self.send_response(status)
            self.send_header("content-type", "text/plain; charset=utf-8")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format: str, *args: Any) -> None:
            pass  # the hooks log what matters themselves

    return ThreadingHTTPServer(address, Handler)


# --- TerminateMicrovm ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Credentials:
    access_key: str
    secret_key: str
    session_token: str


def role_credentials(client: httpx.Client) -> Credentials:
    """The MicroVM's execution role, from its metadata service (IMDSv2)."""
    token = client.put(
        f"{IMDS}/api/token", headers={"x-aws-ec2-metadata-token-ttl-seconds": "300"}
    ).raise_for_status()
    found = client.get(
        f"{IMDS}/meta-data/iam/security-credentials/execution_role",
        headers={"x-aws-ec2-metadata-token": token.text},
    ).raise_for_status()
    data = found.json()
    return Credentials(data["AccessKeyId"], data["SecretAccessKey"], data["Token"])


def terminate_request(
    region: str, microvm_id: str, creds: Credentials, now: datetime
) -> httpx.Request:
    """`TerminateMicrovm`, signed with SigV4 — the agent's only AWS call, not worth an SDK."""
    host = f"lambda.{region}.amazonaws.com"
    path = f"/2025-09-09/microvms/{quote(microvm_id, safe='')}"
    stamp = now.strftime("%Y%m%dT%H%M%SZ")
    scope = f"{stamp[:8]}/{region}/lambda/aws4_request"
    signed = {"host": host, "x-amz-date": stamp, "x-amz-security-token": creds.session_token}
    names = ";".join(signed)
    canonical = "\n".join(
        [
            "DELETE",
            quote(path, safe="/"),  # SigV4 encodes the already encoded path once more
            "",
            *(f"{k}:{v}" for k, v in signed.items()),
            "",
            names,
            hashlib.sha256(b"").hexdigest(),
        ]
    )
    to_sign = "\n".join(
        ["AWS4-HMAC-SHA256", stamp, scope, hashlib.sha256(canonical.encode()).hexdigest()]
    )
    key = f"AWS4{creds.secret_key}".encode()
    for part in scope.split("/"):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    authorization = (
        f"AWS4-HMAC-SHA256 Credential={creds.access_key}/{scope}, "
        f"SignedHeaders={names}, Signature={signature}"
    )
    return httpx.Request(
        "DELETE", f"https://{host}{path}", headers={**signed, "authorization": authorization}
    )


def terminate(
    region: str,
    microvm_id: str,
    *,
    client: httpx.Client | None = None,
    sleep: Callable[[float], None] = time.sleep,
) -> bool:
    """Terminate this MicroVM, retrying for about two minutes. False: it lives (and is billed)
    until its maximum duration."""
    # trust_env=False: the metadata service must not be asked through a proxy.
    imds = client or httpx.Client(timeout=5, trust_env=False)
    aws = client or httpx.Client(timeout=15)
    error = ""
    for attempt in range(TERMINATE_ATTEMPTS):
        if attempt:
            sleep(min(2**attempt, 30))
        try:
            creds = role_credentials(imds)
            answer = aws.send(terminate_request(region, microvm_id, creds, datetime.now(UTC)))
        except (httpx.HTTPError, KeyError, ValueError) as exc:
            error = type(exc).__name__  # the message could quote a credentials answer
            continue
        if answer.is_success:
            return True
        error = f"HTTP {answer.status_code}"
    log.error(
        "MicroVM not terminated: it runs until its maximum duration",
        extra={"event": "microvm.terminate_error", "microvm_id": microvm_id, "error": error},
    )
    return False


def main(argv: list[str]) -> int:
    setup_logging()
    if len(argv) == 3 and argv[0] == "terminate":
        return 0 if terminate(argv[1], argv[2]) else 1
    if argv:
        print("usage: python -m agent.microvm [terminate <region> <microvm id>]", file=sys.stderr)
        return 2
    make_server(Hooks(), ("0.0.0.0", HOOKS_PORT)).serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
