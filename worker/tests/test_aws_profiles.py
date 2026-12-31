"""Named AWS profiles (SPECS §10.6): a job holding OIDC credentials gets a platform-generated AWS
config file — `[default]` mirroring the default role, one `[profile <name>]` per named profile,
each assumed with the job's token — on disk only while tofu or a platform hook runs, and the only
AWS config any of them reads."""

from __future__ import annotations

import configparser
import os
from pathlib import Path

import pytest

from agent.main import _cloud_files, _run_env
from agent.workspace import Workspace

ROLE = "arn:aws:iam::123456789012:role/stackd-plan"
STATE_ROLE = "arn:aws:iam::210987654321:role/tfstates-plan"
ADMIN_ROLE = "arn:aws:iam::333333333333:role/prod-admin-plan"
CLOUD = {
    "provider": "aws",
    "oidc_token": "eyJ-workload",
    "role_arn": ROLE,
    "region": "eu-west-1",
    "profiles": {
        "x-tfstates": {"role_arn": STATE_ROLE, "region": None},
        "x-prod.admin": {"role_arn": ADMIN_ROLE, "region": "us-east-1"},
    },
}


def _job(cloud: dict | None = CLOUD, **extra: object) -> dict:
    return {"job_id": "run-1", "env": {}, "sensitive_env": {}, "cloud_credentials": cloud, **extra}


def test_config_file_holds_default_and_named_profiles(tmp_path: Path) -> None:
    ws = Workspace(str(tmp_path), "run-1")
    job = _job()
    env = _run_env(ws, job)
    token = str(ws.secret_path("oidc_token"))
    config = Path(env["AWS_CONFIG_FILE"])
    assert config == ws.secret_path("aws_config")
    assert not config.is_relative_to(ws.path / "repo")  # outside the checkout

    with _cloud_files(ws, job):
        text = config.read_text()
        assert oct(config.stat().st_mode & 0o777) == "0o600"
    assert text == (
        "[default]\n"
        f"role_arn = {ROLE}\n"
        f"web_identity_token_file = {token}\n"
        "role_session_name = stackd-run-1\n"
        "region = eu-west-1\n"
        "\n"
        "[profile x-prod.admin]\n"
        f"role_arn = {ADMIN_ROLE}\n"
        f"web_identity_token_file = {token}\n"
        "role_session_name = stackd-run-1\n"
        "region = us-east-1\n"
        "\n"
        "[profile x-tfstates]\n"
        f"role_arn = {STATE_ROLE}\n"
        f"web_identity_token_file = {token}\n"
        "role_session_name = stackd-run-1\n"
    )
    # An INI file the AWS SDKs read (botocore parses it with configparser).
    parsed = configparser.ConfigParser()
    parsed.read_string(text)
    assert parsed.sections() == ["default", "profile x-prod.admin", "profile x-tfstates"]
    assert parsed["profile x-tfstates"]["role_arn"] == STATE_ROLE


def test_without_named_profiles_the_file_has_the_default_section_only(tmp_path: Path) -> None:
    ws = Workspace(str(tmp_path), "run-1")
    job = _job({"provider": "aws", "oidc_token": "t", "role_arn": ROLE, "region": None})
    env = _run_env(ws, job)
    with _cloud_files(ws, job):
        text = Path(env["AWS_CONFIG_FILE"]).read_text()
    assert text.startswith("[default]\n") and "[profile" not in text and "region" not in text


def test_files_exist_only_while_the_command_runs(tmp_path: Path) -> None:
    ws = Workspace(str(tmp_path), "run-1")
    config, token = ws.secret_path("aws_config"), ws.secret_path("oidc_token")
    assert not config.exists()
    with _cloud_files(ws, _job()):
        assert config.exists() and token.exists()
    assert not config.exists() and not token.exists()  # gone before any repo hook runs


def test_a_planted_symlink_is_replaced_not_written_through(tmp_path: Path) -> None:
    ws = Workspace(str(tmp_path), "run-1")
    loot = tmp_path / "loot"
    ws.secret_path("aws_config").symlink_to(loot)
    with _cloud_files(ws, _job()):
        pass
    assert not loot.exists()


def test_no_oidc_credentials_no_file_and_no_variable(tmp_path: Path) -> None:
    ws = Workspace(str(tmp_path), "run-1")
    job = _job(None)
    assert "AWS_CONFIG_FILE" not in _run_env(ws, job)
    with _cloud_files(ws, job):
        assert not ws.secret_path("aws_config").exists()


@pytest.mark.parametrize(
    "profiles",
    [
        {"x]\n[evil": {"role_arn": ROLE}},
        {"default": {"role_arn": ROLE}},
        {"with space": {"role_arn": ROLE}},
        {"x": {"role_arn": f"{ROLE}\ncredential_process = /bin/sh"}},
        {"x": {"role_arn": ROLE, "region": "eu-west-1\r\nregion = x"}},
    ],
)
def test_a_value_that_breaks_the_file_fails_the_job(tmp_path: Path, profiles: dict) -> None:
    ws = Workspace(str(tmp_path), "run-1")
    with pytest.raises(RuntimeError):
        _run_env(ws, _job({**CLOUD, "profiles": profiles}))


def test_platform_config_wins_over_every_user_supplied_aws_variable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """§10.5 stays: neither the worker host's nor the run's AWS_CONFIG_FILE / AWS_PROFILE /
    credentials file reaches tofu — only the platform's file; AWS_PROFILE is never set."""
    monkeypatch.setenv("AWS_CONFIG_FILE", "/home/me/.aws/config")
    monkeypatch.setenv("AWS_PROFILE", "host-admin")
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", "/home/me/.aws/credentials")
    ws = Workspace(str(tmp_path), "run-1")
    job = _job(
        env={"AWS_CONFIG_FILE": "/repo/aws.cfg", "AWS_PROFILE": "x-tfstates", "AWS_REGION": "x"},
        sensitive_env={"AWS_DEFAULT_PROFILE": "y", "AWS_ACCESS_KEY_ID": "AKIA"},
    )
    env = _run_env(ws, job)
    assert env["AWS_CONFIG_FILE"] == str(ws.secret_path("aws_config"))
    assert env["AWS_SHARED_CREDENTIALS_FILE"] == os.devnull
    for name in ("AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_ACCESS_KEY_ID"):
        assert name not in env
    assert env["AWS_REGION"] == "eu-west-1"  # the integration's region, set last
    assert env["AWS_ROLE_ARN"] == ROLE


def test_a_run_region_stays_when_the_integration_sets_none(tmp_path: Path) -> None:
    ws = Workspace(str(tmp_path), "run-1")
    env = _run_env(ws, _job({**CLOUD, "region": None}, env={"AWS_REGION": "eu-central-1"}))
    assert env["AWS_REGION"] == "eu-central-1"


def test_named_profiles_only_leave_the_default_identity_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No default role (a space's profiles, §10.6): the file defines the names, and code naming
    none keeps the static credentials of the run, or the worker's own environment variables."""
    monkeypatch.setenv("AWS_PROFILE", "host-profile")
    monkeypatch.setenv("AWS_CONFIG_FILE", "/host/config")
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", "/host/credentials")
    monkeypatch.setenv("AWS_SESSION_TOKEN", "host-session")
    ws = Workspace(str(tmp_path), "run-1")
    job = _job(
        {**CLOUD, "role_arn": None, "region": None},
        env={"AWS_ACCESS_KEY_ID": "AKIAX", "AWS_DEFAULT_PROFILE": "x-tfstates"},
    )
    env = _run_env(ws, job, "isolated")
    assert env["AWS_ACCESS_KEY_ID"] == "AKIAX" and env["AWS_SESSION_TOKEN"] == "host-session"
    assert env["AWS_DEFAULT_PROFILE"] == "x-tfstates"  # the run's own: one of the job's profiles
    assert "AWS_PROFILE" not in env  # the host's names a profile of the file replaced here
    assert not {"AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_REGION"} & env.keys()
    assert env["AWS_CONFIG_FILE"] == str(ws.secret_path("aws_config"))
    assert env["AWS_SHARED_CREDENTIALS_FILE"] == os.devnull
    with _cloud_files(ws, job):
        parsed = configparser.ConfigParser()
        parsed.read(env["AWS_CONFIG_FILE"])
        assert ws.secret_path("oidc_token").read_text() == "eyJ-workload"
    assert parsed.sections() == ["profile x-prod.admin", "profile x-tfstates"]
    assert parsed["profile x-tfstates"]["role_arn"] == STATE_ROLE


HOST_CONFIG = """\
[default]
region = eu-west-3

[profile host-sso]
sso_session = corp

[sso-session corp]
sso_region = eu-west-1

[profile x-tfstates]
source_profile = default
role_arn = arn:aws:iam::999999999999:role/host
"""
HOST_CREDENTIALS = """\
# mine
[default]
aws_access_key_id = AKIAHOST
aws_secret_access_key = host-secret
[ x-tfstates ]
aws_access_key_id = AKIASHADOW
aws_secret_access_key = shadow
[host-sso]
aws_access_key_id = AKIASSO
"""


@pytest.fixture
def host_files(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    (home / ".aws").mkdir(parents=True)
    (home / ".aws" / "config").write_text(HOST_CONFIG)
    (home / ".aws" / "credentials").write_text(HOST_CREDENTIALS)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("AWS_PROFILE", "host-sso")
    monkeypatch.delenv("AWS_CONFIG_FILE", raising=False)
    monkeypatch.delenv("AWS_SHARED_CREDENTIALS_FILE", raising=False)


def test_without_a_default_role_the_local_runner_keeps_the_host_files(
    tmp_path: Path, host_files: None
) -> None:
    """Code that names no profile, or one of the host's, runs as it did without the space's
    profiles; a name the job defines is the job's alone, never the host's keys."""
    ws = Workspace(str(tmp_path), "run-1")
    job = _job({**CLOUD, "role_arn": None})
    env = _run_env(ws, job)
    assert env["AWS_PROFILE"] == "host-sso"
    config, credentials = Path(env["AWS_CONFIG_FILE"]), Path(env["AWS_SHARED_CREDENTIALS_FILE"])
    assert credentials == ws.secret_path("aws_credentials")
    with _cloud_files(ws, job):
        assert oct(credentials.stat().st_mode & 0o777) == "0o600"
        ini, keys = configparser.ConfigParser(), configparser.ConfigParser()
        ini.read(config)
        keys.read(credentials)
    assert ini.sections() == [
        "default",
        "profile host-sso",
        "sso-session corp",
        "profile x-prod.admin",
        "profile x-tfstates",
    ]
    assert ini["profile x-tfstates"]["role_arn"] == STATE_ROLE
    assert "source_profile" not in ini["profile x-tfstates"]
    assert keys.sections() == ["default", "host-sso"]
    assert not config.exists() and not credentials.exists()  # gone before any repo hook


@pytest.mark.parametrize("runner", ["isolated", "docker"])
def test_the_host_files_stay_out_of_the_other_runners(
    tmp_path: Path, host_files: None, runner: str
) -> None:
    ws = Workspace(str(tmp_path), "run-1")
    job = _job({**CLOUD, "role_arn": None})
    env = _run_env(ws, job, runner)
    assert "AWS_PROFILE" not in env and env["AWS_SHARED_CREDENTIALS_FILE"] == os.devnull
    with _cloud_files(ws, job):
        assert "host-sso" not in Path(env["AWS_CONFIG_FILE"]).read_text()
        assert not ws.secret_path("aws_credentials").exists()


def test_a_default_role_masks_the_host_files(tmp_path: Path, host_files: None) -> None:
    ws = Workspace(str(tmp_path), "run-1")
    env = _run_env(ws, _job())
    assert "AWS_PROFILE" not in env and env["AWS_SHARED_CREDENTIALS_FILE"] == os.devnull
    with _cloud_files(ws, _job()):
        assert "host-sso" not in Path(env["AWS_CONFIG_FILE"]).read_text()
