"""The IAM documents an environment's cloud integration needs on the AWS side (SPECS §10.3).

Generated here, not in the browser: the issuer and the token's `sub` format (§10.2) are the API's.
Every trust policy pins the env's tier AND the role's phase — only the stack segment is a wildcard —
so the documents cannot loosen the double lock (§2.4). The state role permission policies are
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


def _trust_policy(role: _Role, key: str, tier: str) -> dict[str, Any]:
    subs = [subject(tier, p) for p in PHASES if p in role.phases]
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


def aws_setup(env: Environment, ci: CloudIntegration) -> dict[str, Any]:
    url = issuer()
    key = issuer_key(url)
    warnings: list[dict[str, Any]] = []
    if not url.startswith("https://"):
        warnings.append(
            {
                "code": "issuer_not_https",
                "detail": f"AWS only trusts an HTTPS issuer: {url} cannot be an IAM OIDC provider.",
            }
        )

    targets: list[tuple[str, bool, str | None, str | None]] = [
        ("default", False, ci.plan_role_arn, ci.apply_role_arn)
    ]
    for name, p in sorted((ci.profiles or {}).items()):
        targets.append(
            (name, name == ci.state_profile, p.get("plan_role_arn"), p.get("apply_role_arn"))
        )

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

    providers = sorted({(r.partition, r.account_id) for r in roles.values()})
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
        "providers": [
            {
                "partition": partition,
                "account_id": account,
                "arn": f"arn:{partition}:iam::{account}:oidc-provider/{key}",
            }
            for partition, account in providers
        ],
        "roles": [
            {
                "role_arn": r.arn,
                "partition": r.partition,
                "account_id": r.account_id,
                "phases": [p for p in PHASES if p in r.phases],
                "state_backend": any(u["state_backend"] for u in r.used_by),
                "used_by": r.used_by,
                "trust_policy": _trust_policy(r, key, env.tier),
            }
            for r in roles.values()
        ],
        "state_backend": state,
        "warnings": warnings,
        "notes": NOTES,
    }
