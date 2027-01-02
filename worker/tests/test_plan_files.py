"""The files a plan creates in the checkout (SPECS §7.3) — the zip of `data "archive_file"` — reach
the apply job: tofu doesn't read those data sources again, and the apply starts from a fresh clone."""

from __future__ import annotations

import io
import os
import stat
import zipfile
from pathlib import Path
from typing import Any

import pytest
from tests.test_saved_plan import _FakeClient, _FakeWorkspace, _hook, _job, _patch, _settings

import agent.main as main
import agent.workspace as workspace
from agent.workspace import PlanFilesError, Workspace, add_plan_files, plan_files

FILES = {"builds/fn.zip": b"zip \x00 bytes", ".terraform/modules/m/inner.zip": b"inner"}


def _plan() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("tfplan", b"the reviewed plan")
    return buf.getvalue()


def _put(root: Path, rel: str, data: bytes) -> None:
    (root / rel).parent.mkdir(parents=True, exist_ok=True)
    (root / rel).write_bytes(data)


def _patch_tofu(monkeypatch, files: dict[str, bytes], plan: bytes | None = None) -> dict[str, Any]:
    """tofu faked: `init` installs a provider and a module, `plan` writes `files`, `apply` records
    the files it finds."""
    _patch(monkeypatch, [])
    _FakeWorkspace.repo_hooks = {}
    seen: dict[str, Any] = {}

    def run(cmd: list[str], cwd: Path, *a: Any, **kw: Any) -> int:
        if cmd[1] == "init":
            _put(cwd, ".terraform/providers/p", b"a provider")
            _put(cwd, ".terraform/modules/modules.json", b"{}")
            _put(cwd, ".terraform/modules/m/main.tf", b"")
        return 0

    def stream(cmd: list[str], cwd: Path, env: dict, **kw: Any) -> tuple:
        if cmd[1] == "plan":
            for rel, data in files.items():
                _put(cwd, rel, data)
            out = next(a.removeprefix("-out=") for a in cmd if a.startswith("-out="))
            Path(out).write_bytes(_plan() if plan is None else plan)
            return 2, []
        seen.update({r: (cwd / r).read_bytes() for r in files if (cwd / r).is_file()})
        return 0, []

    monkeypatch.setattr(main, "run_command", run)
    monkeypatch.setattr(main, "stream_json_command", stream)
    return seen


def _plan_job(tmp_path: Path, **job: Any) -> _FakeClient:
    client = _FakeClient()
    main.handle_plan(client, _job("plan", save_plan=True, **job), _settings(tmp_path / "plan"))
    return client


def _checks(client: _FakeClient) -> list[dict]:
    return client.events[-1][1]["result"]["checks"]


def test_the_files_a_plan_creates_reach_the_apply(monkeypatch, tmp_path: Path) -> None:
    seen = _patch_tofu(monkeypatch, FILES)
    planned = _plan_job(tmp_path)
    assert planned.events[-1][0] == "phase_finished"
    saved = planned.uploads["plan.tfplan"]
    # Only what the plan wrote: neither the run's variable files nor what `init` installs.
    assert {p: data for p, (_, data) in plan_files(saved).items()} == FILES
    assert any("builds/fn.zip" in line for line in planned.lines)
    assert _checks(planned) == []
    with zipfile.ZipFile(io.BytesIO(saved)) as z:
        assert z.read("tfplan") == b"the reviewed plan"

    applied = _FakeClient(saved)
    main.handle_apply(applied, _job("apply"), _settings(tmp_path / "apply"))
    assert applied.events[-1][0] == "phase_finished", applied.events
    assert seen == FILES


def test_hooks_cannot_change_the_files(monkeypatch, tmp_path: Path) -> None:
    seen = _patch_tofu(monkeypatch, FILES)
    tamper = _hook("mkdir -p builds && echo tampered > builds/fn.zip")
    _FakeWorkspace.repo_hooks = {"after_plan": tamper, "before_apply": tamper}
    planned = _plan_job(tmp_path)
    applied = _FakeClient(planned.uploads["plan.tfplan"])
    main.handle_apply(applied, _job("apply"), _settings(tmp_path / "apply"))
    assert seen == FILES


def test_a_plan_that_creates_nothing_is_saved_as_is(monkeypatch, tmp_path: Path) -> None:
    _patch_tofu(monkeypatch, {})
    assert _plan_job(tmp_path).uploads["plan.tfplan"] == _plan()


@pytest.mark.parametrize("case", ["too large", "encrypted", "too much to read"])
def test_files_that_cannot_be_saved_warn_the_reviewer(
    monkeypatch, tmp_path: Path, case: str
) -> None:
    plan = b"not a zip" if case == "encrypted" else _plan()
    _patch_tofu(monkeypatch, FILES, plan)
    if case == "too large":
        monkeypatch.setattr(workspace, "MAX_SAVED_PLAN_BYTES", 10)
    if case == "too much to read":
        monkeypatch.setattr(workspace, "_MAX_PLAN_FILES_BYTES", 3)
    client = _plan_job(tmp_path)
    assert client.events[-1][0] == "phase_finished"
    assert client.uploads["plan.tfplan"] == plan
    [check] = _checks(client)
    assert (check["name"], check["status"]) == ("plan_files_not_saved", "warn")


def test_an_apply_whose_files_cannot_be_restored_applies_nothing(
    monkeypatch, tmp_path: Path
) -> None:
    seen = _patch_tofu(monkeypatch, FILES)
    outside = tmp_path / "outside"
    outside.mkdir()
    _FakeWorkspace.repo_hooks = {"before_apply": _hook(f"ln -s {outside} builds")}
    client = _FakeClient(add_plan_files(_plan(), {"builds/fn.zip": (0o644, b"x")}))
    main.handle_apply(client, _job("apply"), _settings(tmp_path / "apply"))
    kind, event = client.events[-1]
    assert kind == "job_failed" and "not restored, not applied" in event["result"]["error"]
    assert seen == {} and list(outside.iterdir()) == []


def test_files_since_follows_no_symlink_and_ignores_a_chown(tmp_path: Path) -> None:
    ws = Workspace(str(tmp_path / "ws"), "j")
    repo = ws.path / "repo"
    _put(repo, "main.tf", b"a")
    _put(repo, "other/shared.tf", b"a")
    marks = ws.checkout_marks()
    (tmp_path / "secret").write_bytes(b"secret")
    (repo / "link").symlink_to(tmp_path / "secret")
    os.mkfifo(repo / "fifo")
    (repo / "main.tf").chmod(0o600)  # moves the ctime, as the isolated runner's chown does
    _put(repo, ".git/x", b"git")
    _put(repo, "other/made.sh", b"made")
    (repo / "other/made.sh").chmod(0o755)
    files = ws.files_since(marks)
    assert files == {"other/made.sh": (0o755, b"made")}

    again = Workspace(str(tmp_path / "again"), "j")
    (again.path / "repo").mkdir()
    again.restore_files(plan_files(add_plan_files(_plan(), files)))
    made = again.path / "repo/other/made.sh"
    assert made.read_bytes() == b"made" and stat.S_IMODE(made.stat().st_mode) == 0o755


@pytest.mark.parametrize("rel", ["../x", "/etc/x", "a/../../x", ".git/hooks/x"])
def test_restore_refuses_a_path_out_of_the_checkout(tmp_path: Path, rel: str) -> None:
    ws = Workspace(str(tmp_path), "j")
    (ws.path / "repo").mkdir()
    with pytest.raises(PlanFilesError):
        ws.restore_files({rel: (0o644, b"x")})
