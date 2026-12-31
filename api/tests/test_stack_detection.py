"""Stack detection (SPECS §18.7): what a clone proposes, for the usual repository layouts."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.enums import Tool
from app.errors import ProblemException
from app.stacks.detection import DetectedStack, detect_stacks, guess_tier

PARTIAL = 'terraform {\n  backend "s3" {}\n}\n'


def _write(root: Path, files: dict[str, str]) -> None:
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


def _detect(root: Path, files: dict[str, str], **kw: object) -> dict[str, DetectedStack]:
    _write(root, files)
    args: dict = {
        "owner": "acme",
        "name": "infra",
        "host": "github.com",
        "max_tf_files": 100,
        "taken": set(),
    }
    found, truncated = detect_stacks(root, **{**args, **kw})
    assert not truncated
    return {s.project_root: s for s in found}


def _envs(stack: DetectedStack) -> list[tuple[str, str | None, list[str]]]:
    return [(e.name, e.backend_config_file, e.var_files) for e in stack.environments]


@pytest.mark.parametrize(
    ("files", "expected"),
    [
        (
            ["prod.ew1.config", "prod.ew1.tfvars", "dev.ew1.config", "dev.ew1.tfvars"],
            [
                ("dev-ew1", "dev.ew1.config", ["dev.ew1.tfvars"]),
                ("prod-ew1", "prod.ew1.config", ["prod.ew1.tfvars"]),
            ],
        ),
        (
            ["ew1/prod.config", "ew1/prod.tfvars"],
            [("prod-ew1", "ew1/prod.config", ["ew1/prod.tfvars"])],
        ),
        (
            ["backend/prod.config", "vars/prod.tfvars"],
            [("prod", "backend/prod.config", ["vars/prod.tfvars"])],
        ),
        (
            ["environments/prod/backend.config", "environments/prod/vars.tfvars"],
            [("prod", "environments/prod/backend.config", ["environments/prod/vars.tfvars"])],
        ),
        (["prod.s3.tfbackend"], [("prod", "prod.s3.tfbackend", [])]),
        (
            ["backend-prod.config", "prod.tfvars"],
            [("prod", "backend-prod.config", ["prod.tfvars"])],
        ),
        (
            # Examples are ignored, and what the tool loads by itself is no var file.
            [
                "prod.config",
                "example.config",
                "env.example.tfvars",
                "terraform.tfvars",
                "x.auto.tfvars",
            ],
            [("prod", "prod.config", [])],
        ),
    ],
)
def test_environments_from_backend_and_tfvars_files(
    tmp_path: Path, files: list[str], expected: list
) -> None:
    found = _detect(tmp_path, {"app/main.tf": PARTIAL, **{f"app/{f}": "" for f in files}})
    assert _envs(found["app"]) == expected


def test_nested_stacks_keep_their_own_files(tmp_path: Path) -> None:
    found = _detect(
        tmp_path,
        {
            "src/app/main.tf": PARTIAL,
            "src/app/prod.config": "",
            "src/app/ew1/db/main.tf": PARTIAL,
            "src/app/ew1/db/dev.config": "",
            "modules/x/main.tf": 'resource "terraform_data" "x" {}',
            ".terraform/modules/y/main.tf": PARTIAL,
        },
    )
    assert {r: s.name for r, s in found.items()} == {
        "src/app": "app",
        "src/app/ew1/db": "app-ew1-db",
    }
    assert [e.name for e in found["src/app"].environments] == ["prod"]
    assert [e.name for e in found["src/app/ew1/db"].environments] == ["dev"]


def test_a_complete_backend_is_one_state(tmp_path: Path) -> None:
    complete = 'terraform {\n  backend "s3" {\n    bucket = "b"\n    key = "k"\n  }\n}\n'
    found = _detect(
        tmp_path,
        {
            "one/main.tf": complete,
            "one/prod.tfvars": "",
            "many/main.tf": complete,
            "many/dev.tfvars": "",
            "many/prod.tfvars": "",
            "bucket-only/main.tf": complete.replace('    key = "k"\n', ""),
        },
    )
    assert _envs(found["one"]) == [("prod", None, ["prod.tfvars"])]
    # Two environments on one state would destroy each other's resources: never proposed.
    assert found["many"].environments == [] and "single state" in found["many"].warnings[0]
    assert found["bucket-only"].environments == []
    assert "partial" in found["bucket-only"].warnings[0]


def test_comments_and_other_backends_are_not_stacks(tmp_path: Path) -> None:
    found = _detect(
        tmp_path,
        {
            "a/main.tf": '# terraform { backend "s3" {} }\n/* backend "s3" {} */ terraform {}\n',
            "b/main.tf": 'resource "x" "y" {\n  url = "https://example.com//a#b"\n}\n',
        },
    )
    assert found == {}


def test_modules_give_trigger_paths_and_module_repos(tmp_path: Path) -> None:
    main = PARTIAL + "\n".join(
        f'module "m{i}" {{\n  source = "{s}"\n}}'
        for i, s in enumerate(
            [
                "../../modules/a",
                "./local",
                "../../../outside",
                "git::https://github.com/acme/tf-modules.git//vpc?ref=v1",
                "git@github.com:Acme/other.git",
                "github.com/someone-else/public",
                "git::https://github.com/acme/infra.git//modules/z",  # the repository itself
                "terraform-aws-modules/vpc/aws",
            ]
        )
    )
    found = _detect(
        tmp_path,
        {
            "src/app/main.tf": main,
            "src/app/prod.config": "",
            "modules/a/main.tf": 'module "b" { source = "../b" }',  # on one line
            "modules/b/main.tf": 'module "a" {\n  source = "../a"\n}',  # a cycle ends
        },
    )
    assert found["src/app"].trigger_paths == ["modules/a/**", "modules/b/**"]
    assert found["src/app"].module_repos == ["other", "tf-modules"]


@pytest.mark.parametrize(
    ("files", "expected", "warned"),
    [
        ({}, (Tool.opentofu, "1.12"), True),
        ({".tool-versions": "nodejs 22\nterraform 1.14.9 # pinned\n"}, (Tool.terraform, "1.14.9"), False),
        ({".tool-versions": "terraform 1.5.7", "app/.opentofu-version": "1.11.2\n"}, (Tool.opentofu, "1.11.2"), False),
        ({".terraform-version": "latest"}, (Tool.terraform, "1.14"), False),
        ({"app/.terraform.lock.hcl": 'provider "registry.terraform.io/hashicorp/aws" {}'}, (Tool.terraform, "1.14"), False),
        ({"app/v.tf": 'terraform {\n  required_version = "~> 1.10.2"\n}'}, (Tool.opentofu, "1.10"), True),
        ({"app/v.tf": 'terraform {\n  required_version = ">= 1.5"\n}'}, (Tool.opentofu, "1.12"), True),
    ],
)  # fmt: skip
def test_tool_and_version(
    tmp_path: Path, files: dict[str, str], expected: tuple, warned: bool
) -> None:
    stack = _detect(tmp_path, {"app/main.tf": PARTIAL, "app/prod.config": "", **files})["app"]
    assert (stack.tool, stack.tool_version) == expected
    assert any("which tool" in w for w in stack.warnings) is warned


def test_names_never_collide(tmp_path: Path) -> None:
    files = {f"{d}/main.tf": PARTIAL for d in ("src/app", "infra/app", ".")}
    found = _detect(tmp_path, files, taken={"app"})
    assert sorted(s.name for s in found.values()) == ["app-2", "app-3", "infra"]


def test_a_link_out_of_the_clone_is_never_read(tmp_path: Path) -> None:
    outside = tmp_path / "outside.tf"
    outside.write_text(PARTIAL)
    clone = tmp_path / "clone"
    (clone / "app").mkdir(parents=True)
    (clone / "app" / "main.tf").symlink_to(outside)
    assert _detect(clone, {}) == {}


def test_too_many_files_are_refused(tmp_path: Path) -> None:
    with pytest.raises(ProblemException) as exc:
        _detect(tmp_path, {f"a/{i}.tf": "" for i in range(4)}, max_tf_files=3)
    assert exc.value.status == 413


def test_guess_tier() -> None:
    tiers = ["dev", "staging", "prod"]
    assert guess_tier("prod-ew1", tiers) == "prod"
    assert guess_tier("production", tiers) == "prod"
    assert guess_tier("preproduction-ew1", tiers) == "staging"
    assert guess_tier("shared-services", tiers) is None  # a person chooses
    assert guess_tier("dev-prod", tiers) is None  # ambiguous
    assert guess_tier("production", ["production", "prod"]) == "production"
