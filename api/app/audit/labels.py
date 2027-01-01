"""Human labels for audit events (SPECS §6.4): what a target and an actor *are*, read off the rows
they point at, for a page of events in one query per target kind — never per event.

A target that no longer exists (deleted since) falls back to the name its event recorded in its
context, if any; else None. Labels are derived on read, never stored: the trail stays append-only.
"""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.enums import AuditActorKind
from app.models.audit import AuditEvent
from app.models.dependency import EnvDependency
from app.models.environment import Environment
from app.models.hook import Hook
from app.models.notification import NotificationTarget
from app.models.oidc import OidcSigningKey
from app.models.rollout import EnvRollout
from app.models.run import Run
from app.models.run_comment import RunComment
from app.models.space import Space
from app.models.stack import Stack
from app.models.tier import Tier
from app.models.user import User
from app.models.variable import Variable
from app.models.variable_set import VariableSet
from app.models.worker import Worker, WorkerPool

# A target kind → the word its label starts with (an environment's label is its `stack/env`).
_KIND_WORDS = {
    "stack": "stack",
    "space": "space",
    "user": "user",
    "worker_pool": "pool",
    "worker": "worker",
    "tier": "tier",
    "variable_set": "variable set",
    "variable": "variable",
    "hook": "hook",
    "notification_target": "notification",
    "rollout": "rollout",
    "oidc_key": "OIDC key",
}

# Simple kinds: one column read by id.
_NAMED: dict[str, Any] = {
    "stack": (Stack, Stack.name),
    "space": (Space, Space.name),
    "user": (User, User.email),
    "worker_pool": (WorkerPool, WorkerPool.name),
    "worker": (Worker, Worker.name),
    "tier": (Tier, Tier.name),
    "variable_set": (VariableSet, VariableSet.name),
    "variable": (Variable, Variable.name),
    "hook": (Hook, Hook.name),
    "notification_target": (NotificationTarget, NotificationTarget.name),
    "rollout": (EnvRollout, EnvRollout.name),
    "oidc_key": (OidcSigningKey, OidcSigningKey.kid),
}


def short_id(value: uuid.UUID) -> str:
    """The front's `shortId`: the last 8 hex characters (a UUIDv7's random tail, not its time)."""
    return value.hex[-8:]


async def _env_labels(session: AsyncSession, env_ids: set[uuid.UUID]) -> dict[uuid.UUID, str]:
    if not env_ids:
        return {}
    rows = await session.execute(
        select(Environment.id, Stack.name, Environment.name)
        .join(Stack, Stack.id == Environment.stack_id)
        .where(Environment.id.in_(env_ids))
    )
    return {env_id: f"{stack}/{env}" for env_id, stack, env in rows}


async def _run_envs(session: AsyncSession, run_ids: set[uuid.UUID]) -> dict[uuid.UUID, uuid.UUID]:
    if not run_ids:
        return {}
    rows = await session.execute(select(Run.id, Run.environment_id).where(Run.id.in_(run_ids)))
    return {run_id: env_id for run_id, env_id in rows}


def _context_name(event: AuditEvent) -> str | None:
    ctx = event.context or {}
    for key in ("name", "email", "kid"):
        value = ctx.get(key)
        if isinstance(value, str) and value:
            return value
    return None


async def target_labels(
    session: AsyncSession, events: Sequence[AuditEvent]
) -> dict[uuid.UUID, str | None]:
    """event id → its target's label: `demo-network/prod` (environment), `run a638484c ·
    demo-network/prod`, `stack demo-app`, `pool local`, `user bob@dev.local`, `space demo`, …"""
    by_kind: dict[str, set[uuid.UUID]] = {}
    for e in events:
        if e.target_kind and e.target_id:
            by_kind.setdefault(e.target_kind, set()).add(e.target_id)

    names: dict[tuple[str, uuid.UUID], str] = {}
    for named_kind, ids in by_kind.items():
        if named_kind in _NAMED:
            model, column = _NAMED[named_kind]
            rows = await session.execute(select(model.id, column).where(model.id.in_(ids)))
            word = _KIND_WORDS[named_kind]
            names.update({(named_kind, i): f"{word} {n}" for i, n in rows})

    # Runs, comments and dependencies are labelled by the environment(s) they belong to.
    comment_runs: dict[uuid.UUID, uuid.UUID] = {}
    if by_kind.get("comment"):
        rows = await session.execute(
            select(RunComment.id, RunComment.run_id).where(RunComment.id.in_(by_kind["comment"]))
        )
        comment_runs = {cid: rid for cid, rid in rows}
    deps: dict[uuid.UUID, tuple[uuid.UUID, uuid.UUID]] = {}
    if by_kind.get("dependency"):
        rows = await session.execute(
            select(
                EnvDependency.id, EnvDependency.upstream_env_id, EnvDependency.downstream_env_id
            ).where(EnvDependency.id.in_(by_kind["dependency"]))
        )
        deps = {did: (up, down) for did, up, down in rows}
    run_envs = await _run_envs(session, set(by_kind.get("run", set())) | set(comment_runs.values()))
    env_ids = set(by_kind.get("environment", set())) | set(run_envs.values())
    for up, down in deps.values():
        env_ids |= {up, down}
    envs = await _env_labels(session, env_ids)

    def run_label(run_id: uuid.UUID) -> str:
        env_id = run_envs.get(run_id)
        env = envs.get(env_id) if env_id is not None else None
        return f"run {short_id(run_id)}" + (f" · {env}" if env else "")

    out: dict[uuid.UUID, str | None] = {}
    for e in events:
        kind, tid = e.target_kind, e.target_id
        label: str | None = None
        if kind and tid:
            if kind == "environment":
                label = envs.get(tid)
            elif kind == "run":
                label = run_label(tid)
            elif kind == "bulk_plan":
                label = f"bulk plan {short_id(tid)}"
            elif kind == "comment" and tid in comment_runs:
                label = f"comment on {run_label(comment_runs[tid])}"
            elif kind == "dependency" and tid in deps:
                up, down = deps[tid]
                label = f"dependency {envs.get(up, '?')} → {envs.get(down, '?')}"
            else:
                label = names.get((kind, tid))
        if label is None and kind:
            # Gone since: the name the event itself recorded.
            name = _context_name(e)
            if name:
                label = f"{_KIND_WORDS.get(kind, kind.replace('_', ' '))} {name}"
        out[e.id] = label
    return out


async def actor_labels(session: AsyncSession, events: Sequence[AuditEvent]) -> dict[uuid.UUID, str]:
    """event id → who acted: the user's email, `worker <name>`, `system`, `webhook`."""
    worker_ids = {
        e.actor_id for e in events if e.actor_kind == AuditActorKind.worker and e.actor_id
    }
    workers: dict[uuid.UUID, str] = {}
    if worker_ids:
        rows = await session.execute(
            select(Worker.id, Worker.name).where(Worker.id.in_(worker_ids))
        )
        workers = {wid: name for wid, name in rows}
    out: dict[uuid.UUID, str] = {}
    for e in events:
        if e.actor_kind == AuditActorKind.user:
            out[e.id] = e.actor_email or (f"user {short_id(e.actor_id)}" if e.actor_id else "user")
        elif e.actor_kind == AuditActorKind.worker:
            name = workers.get(e.actor_id) if e.actor_id else None
            out[e.id] = f"worker {name}" if name else "worker"
        else:
            out[e.id] = e.actor_kind.value  # "system" | "webhook"
    return out
