"""The IAM documents a cloud integration, or a space's profiles, need on the AWS side (SPECS §10.3).

Generated here, not in the browser: the issuer and the token's `sub` format (§10.2) are the API's.
Every trust policy pins the tier — the env's, or the ones picked for a space's profiles — AND the
role's phase: only the stack segment is a wildcard, so the documents cannot loosen the double lock
(§2.4). The state role permission policies are
templates: the bucket and key live in the repo's backend configuration, which the API never reads.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from app.config import get_settings
from app.models.environment import Environment
from app.models.oidc import CloudIntegration
from app.oidc.issuer import AUDIENCE

_ROLE_ARN = re.compile(r"^arn:(aws[a-z-]*):iam::(\d{12}):role/.+$")
POLICY_VERSION = "2012-10-17"
PHASES = ("plan", "apply")

STATE_BUCKET = "<STATE_BUCKET>"
KEY_PREFIX = "<KEY_PREFIX>"
KMS_KEY_ARN = "<KMS_KEY_ARN>"
LOCK_TABLE_ARN = "<LOCK_TABLE_ARN>"

NOTES = [
    "A role shared by environments of several tiers needs one `sub` value per tier in its trust "
    "policy (the union). Never share an apply role across tiers: a lower tier's apply token could "
    "then assume it, which weakens the tier lock.",
    "Apply roles cannot be tested from Stackd: that would take signing an apply-phase token "
    "outside an apply job. A real apply is their first test.",
]


def issuer() -> str:
    return get_settings().stackd_public_url.rstrip("/")


def issuer_key(url: str) -> str:
    """The issuer as IAM names it — the provider ARN's suffix and the condition keys' prefix:
    host and path, no scheme."""
    return re.sub(r"^https?://", "", url)


def subject(tier: str, phase: str) -> str:
    return f"run:{tier}:*:{phase}"


@dataclass
class _Role:
    arn: str
    partition: str
    account_id: str
    phases: set[str] = field(default_factory=set)
    used_by: list[dict[str, Any]] = field(default_factory=list)


# (target, is the state backend identity, plan role, apply role)
_Target = tuple[str, bool, str | None, str | None]


def _trust_policy(role: _Role, key: str, tiers: list[str]) -> dict[str, Any]:
    subs = [subject(tier, p) for p in PHASES if p in role.phases for tier in tiers]
    return {
        "Version": POLICY_VERSION,
        "Statement": [
            {
                "Effect": "Allow",
                "Principal": {
                    "Federated": f"arn:{role.partition}:iam::{role.account_id}:oidc-provider/{key}"
                },
                "Action": "sts:AssumeRoleWithWebIdentity",
                "Condition": {
                    "StringEquals": {f"{key}:aud": AUDIENCE},
                    "StringLike": {f"{key}:sub": subs[0] if len(subs) == 1 else subs},
                },
            }
        ],
    }


def _state_policies(partition: str) -> dict[str, dict[str, Any]]:
    """Permission policy templates of the state profile's roles (§10.3), placeholders unfilled."""
    bucket = f"arn:{partition}:s3:::{STATE_BUCKET}"
    objects = f"{bucket}/{KEY_PREFIX}*"
    locks = f"{bucket}/{KEY_PREFIX}*.tflock"
    list_bucket = {
        "Sid": "ListStateBucket",
        "Effect": "Allow",
        "Action": "s3:ListBucket",
        "Resource": bucket,
        "Condition": {"StringLike": {"s3:prefix": [f"{KEY_PREFIX}*"]}},
    }
    plan = [
        list_bucket,
        {"Sid": "ReadState", "Effect": "Allow", "Action": "s3:GetObject", "Resource": objects},
        {
            "Sid": "StateLockFile",
            "Effect": "Allow",
            "Action": ["s3:PutObject", "s3:DeleteObject"],
            "Resource": locks,
        },
    ]
    apply = [
        list_bucket,
        {
            "Sid": "ReadWriteState",
            "Effect": "Allow",
            "Action": ["s3:GetObject", "s3:PutObject"],
            "Resource": objects,
        },
        {"Sid": "StateLockFile", "Effect": "Allow", "Action": "s3:DeleteObject", "Resource": locks},
    ]
    lock_table = {
        "Sid": "LegacyLockTable",
        "Effect": "Allow",
        "Action": [
            "dynamodb:DescribeTable",
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:DeleteItem",
        ],
        "Resource": LOCK_TABLE_ARN,
    }

    def kms(actions: list[str]) -> dict[str, Any]:
        return {
            "Sid": "StateBucketKms",
            "Effect": "Allow",
            "Action": actions,
            "Resource": KMS_KEY_ARN,
        }

    # A plan writes the `.tflock` object: on an SSE-KMS bucket that needs a data key too.
    kms_actions = {
        "plan": ["kms:Decrypt", "kms:GenerateDataKey"],
        "apply": ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey"],
    }
    out: dict[str, dict[str, Any]] = {}
    for phase, statements in (("plan", plan), ("apply", apply)):
        out[phase] = {
            "policy": {"Version": POLICY_VERSION, "Statement": statements},
            "optional": [
                {
                    "id": "dynamodb_lock_table",
                    "title": "Legacy DynamoDB lock table (`dynamodb_table` in the backend)",
                    "statement": lock_table,
                },
                {
                    "id": "sse_kms",
                    "title": "SSE-KMS on the state bucket",
                    "statement": kms(kms_actions[phase]),
                },
            ],
        }
    return out


def _issuer_warnings(url: str) -> list[dict[str, Any]]:
    if url.startswith("https://"):
        return []
    return [
        {
            "code": "issuer_not_https",
            "detail": f"AWS only trusts an HTTPS issuer: {url} cannot be an IAM OIDC provider.",
        }
    ]


def _collect_roles(targets: list[_Target]) -> tuple[list[_Role], list[dict[str, Any]]]:
    """Each distinct role with what uses it, and what is wrong with the set."""
    warnings: list[dict[str, Any]] = []
    roles: dict[str, _Role] = {}
    for target, state_backend, plan_arn, apply_arn in targets:
        for phase, arn in (("plan", plan_arn), ("apply", apply_arn)):
            if not arn:
                continue
            role = roles.get(arn)
            if role is None:
                m = _ROLE_ARN.match(arn)
                if m is None:
                    warnings.append(
                        {
                            "code": "invalid_role_arn",
                            "role_arn": arn,
                            "detail": f"Not an IAM role ARN: no trust policy for the {target} "
                            f"{phase} role.",
                        }
                    )
                    continue
                role = roles[arn] = _Role(arn=arn, partition=m[1], account_id=m[2])
            role.phases.add(phase)
            role.used_by.append({"target": target, "phase": phase, "state_backend": state_backend})

    for role in roles.values():
        if role.phases == set(PHASES):
            warnings.append(
                {
                    "code": "role_shared_by_plan_and_apply",
                    "role_arn": role.arn,
                    "detail": "This role is both a plan and an apply role: plan tokens can assume "
                    "it, so a plan (a pull request's included) gets its write permissions. Use a "
                    "read-only role for plan.",
                }
            )
    return list(roles.values()), warnings


def _providers_out(roles: list[_Role], key: str) -> list[dict[str, str]]:
    return [
        {
            "partition": partition,
            "account_id": account,
            "arn": f"arn:{partition}:iam::{account}:oidc-provider/{key}",
        }
        for partition, account in sorted({(r.partition, r.account_id) for r in roles})
    ]


def _roles_out(roles: list[_Role], key: str, tiers: list[str]) -> list[dict[str, Any]]:
    return [
        {
            "role_arn": r.arn,
            "partition": r.partition,
            "account_id": r.account_id,
            "phases": [p for p in PHASES if p in r.phases],
            "state_backend": any(u["state_backend"] for u in r.used_by),
            "used_by": r.used_by,
            "trust_policy": _trust_policy(r, key, tiers),
        }
        for r in roles
    ]


def space_aws_setup(profiles: dict[str, dict[str, str | None]], tiers: list[str]) -> dict[str, Any]:
    """The same documents for a space's profiles (§10.6). A profile does not say which tiers use
    it: the caller picks them, and they are the only ones the trust policies accept."""
    url = issuer()
    key = issuer_key(url)
    roles, warnings = _collect_roles(
        [
            (name, False, p.get("plan_role_arn"), p.get("apply_role_arn"))
            for name, p in sorted(profiles.items())
        ]
    )
    if len(tiers) > 1:
        warnings.append(
            {
                "code": "apply_role_shared_across_tiers",
                "detail": f"These policies let {', '.join(tiers)} assume the same apply roles: "
                "whoever may apply on one of these tiers can change what the role reaches for the "
                "others. Generate one tier at a time, unless a role really serves them all.",
            }
        )
    return {
        "issuer": url,
        "audience": AUDIENCE,
        "tiers": tiers,
        "subjects": {phase: [subject(t, phase) for t in tiers] for phase in PHASES},
        "providers": _providers_out(roles, key),
        "roles": _roles_out(roles, key, tiers),
        "warnings": _issuer_warnings(url) + warnings,
        "notes": NOTES,
    }


def aws_setup(env: Environment, ci: CloudIntegration) -> dict[str, Any]:
    """The documents of the integration's own roles: a profile inherited from the space is not
    listed, since nothing says its role is meant to trust this environment's tier."""
    url = issuer()
    key = issuer_key(url)
    targets: list[_Target] = [("default", False, ci.plan_role_arn, ci.apply_role_arn)]
    for name, p in sorted((ci.profiles or {}).items()):
        targets.append(
            (name, name == ci.state_profile, p.get("plan_role_arn"), p.get("apply_role_arn"))
        )
    roles, role_warnings = _collect_roles(targets)
    warnings = _issuer_warnings(url) + role_warnings

    state: dict[str, Any] | None = None
    if ci.state_profile and ci.state_profile in (ci.profiles or {}):
        if env.managed_state:
            warnings.append(
                {
                    "code": "state_profile_unused",
                    "detail": f"`{ci.state_profile}` is the state backend identity, but Stackd "
                    "manages this environment's state: init does not use it.",
                }
            )
        profile = ci.profiles[ci.state_profile]
        m = _ROLE_ARN.match(profile.get("plan_role_arn") or "")
        policies = _state_policies(m[1] if m else "aws")
        state = {
            "profile": ci.state_profile,
            "placeholders": [STATE_BUCKET, KEY_PREFIX, KMS_KEY_ARN, LOCK_TABLE_ARN],
            "roles": [
                {"phase": phase, "role_arn": profile.get(f"{phase}_role_arn"), **policies[phase]}
                for phase in PHASES
            ],
        }

    return {
        "issuer": url,
        "audience": AUDIENCE,
        "tier": env.tier,
        "subjects": {phase: subject(env.tier, phase) for phase in PHASES},
        "providers": _providers_out(roles, key),
        "roles": _roles_out(roles, key, [env.tier]),
        "state_backend": state,
        "warnings": warnings,
        "notes": NOTES,
    }
