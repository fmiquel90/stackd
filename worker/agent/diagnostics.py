from __future__ import annotations

import os
import platform
import shutil
import subprocess
from typing import Any

from agent import __version__
from agent.config import Settings
from agent.docker_engine import DockerEngine
from agent.logging import recent_logs
from agent.orphans import JOB_LABEL

# A strictly read-only debug bundle. NEVER includes secret values — only env var NAMES, never
# their values (names like AWS_SECRET_ACCESS_KEY are fine; the value is what's secret).


def _cmd(args: list[str]) -> str:
    try:
        out = subprocess.run(args, capture_output=True, text=True, timeout=10)
        return (out.stdout or out.stderr).strip()[:2000]
    except Exception as exc:  # noqa: BLE001
        return f"<error: {exc}>"


def _job_containers(settings: Settings) -> list[str] | str:
    """The job containers on this host, through the Docker Engine API: the worker image has no
    docker CLI."""
    if settings.runner != "docker":
        return f"n/a ({settings.runner} runner)"
    try:
        found = DockerEngine(settings.docker_host, timeout=10.0).containers(JOB_LABEL)
        return [f"{', '.join(c.get('Names') or [])} {c.get('Status', '')}".strip() for c in found]
    except Exception as exc:  # noqa: BLE001
        return f"<error: {exc}>"


def _tools(settings: Settings) -> dict[str, Any]:
    """What runs the jobs: the pinned images of the `docker` runner, else this host's binaries."""
    if settings.runner == "docker":
        return {"images": dict(settings.runner_images)}
    return {"tofu": _cmd(["tofu", "version"]), "terraform": _cmd(["terraform", "version"])}


def collect(settings: Settings) -> dict[str, Any]:
    usage = shutil.disk_usage("/")
    return {
        "agent_version": __version__,
        "platform": platform.platform(),
        "python": platform.python_version(),
        "runner": settings.runner,
        "api_url": settings.api_url,
        "tools": {**_tools(settings), "git": _cmd(["git", "--version"])},
        "disk": {
            "total_gb": round(usage.total / 1e9, 1),
            "free_gb": round(usage.free / 1e9, 1),
            "used_pct": round(100 * usage.used / usage.total, 1),
        },
        "job_containers": _job_containers(settings),
        # Names only — values are never exposed.
        "env_var_names": sorted(os.environ.keys()),
        "recent_logs": recent_logs()[-50:],
    }
