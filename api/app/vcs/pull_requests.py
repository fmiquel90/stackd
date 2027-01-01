"""From a `pull_request` event to its plans (SPECS §18.3): which stacks the changed files concern,
the runs of the previous head stopped, one proposed run per environment left."""

from __future__ import annotations

import asyncio
import logging
import uuid
from collections.abc import Iterable, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
from sqlalchemy import select, text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app import outbox
from app.config import get_settings
from app.enums import (
    TERMINAL_STATES,
    WORKER_EXECUTING_STATES,
    RunEventActor,
    RunState,
    RunType,
    TriggeredBy,
)
from app.errors import ProblemException
from app.github_app.client import GithubUnavailable
from app.logging import get_logger
from app.models.environment import Environment
from app.models.github_app import GithubApp
from app.models.pull_request import PullRequest
from app.models.run import Run
from app.models.stack import Stack
from app.models.vcs import VcsOutbox
from app.runs.service import request_cancel, trigger_run
from app.runs.transition import transition
from app.stacks.access import load_apps
from app.stacks.paths import touches_stack
from app.vcs import github
from app.vcs.credentials import REFUSALS, first_accepted

_log = get_logger("stackd.vcs")

# GitHub gives up on a delivery after 10 s: the webhook reads the file list within this, and leaves
# what takes longer to the scheduler.
WEBHOOK_BUDGET = 5.0
_SCHEDULER_BUDGET = 60.0
# How long the scheduler leaves a new event to the webhook that received it.
_WEBHOOK_HEAD_START = timedelta(seconds=30)
_FILES_UNREADABLE = "GitHub did not list the changed files. Push again to retry."


def _event_time(pr: dict[str, Any]) -> datetime | None:
    try:
        return datetime.fromisoformat(pr["updated_at"])
    except (KeyError, TypeError, ValueError):
        return None


async def handle_event(session: AsyncSession, payload: dict[str, Any], stacks: list[Stack]) -> int:
    """Act on a `pull_request` delivery for the stacks that authenticated it. Returns the number of
    runs created."""
    action = payload.get("action")
    pr = payload.get("pull_request") or {}
    number = payload.get("number") or pr.get("number")
    repo = github.parse_owner_repo(stacks[0].repo_url)  # they all have the payload's repository
    if not isinstance(number, int) or repo is None:
        return 0
    key = (repo[0].lower(), repo[1].lower(), number)
    if action == "closed":
        if await _close(session, key, _event_time(pr)):
            await end_runs(session, stacks, number, reason="pr_closed")
        return 0
    base = (pr.get("base") or {}).get("ref")
    head = (pr.get("head") or {}).get("sha")
    if action not in ("opened", "synchronize", "reopened") or not base or not head:
        return 0
    pr_id = await _record(session, key, base, head, _event_time(pr), stacks)
    if pr_id is None:
        return 0
    # Nobody waits for the previous head's plans any more, and they hold the workers.
    await end_runs(session, stacks, number, reason="pr_updated")
    return await plan(session, pr_id, budget=WEBHOOK_BUDGET)


async def _locked(session: AsyncSession, *where: Any) -> PullRequest | None:
    return (
        await session.execute(
            select(PullRequest)
            .where(*where)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()


def _is_late(pr: PullRequest, event_at: datetime | None) -> bool:
    """GitHub does not deliver in order: an event older than the last one taken says nothing new,
    and would stop the runs of the current head."""
    return event_at is not None and pr.event_at is not None and event_at < pr.event_at


def _is(key: tuple[str, str, int]) -> tuple[Any, ...]:
    return PullRequest.owner == key[0], PullRequest.repo == key[1], PullRequest.number == key[2]


async def _record(
    session: AsyncSession,
    key: tuple[str, str, int],
    base: str,
    head: str,
    event_at: datetime | None,
    stacks: list[Stack],
) -> uuid.UUID | None:
    """Write down what is to plan, in the transaction that records the delivery: from there on, a
    GitHub outage or a restart only delays the plans. None for an event that came too late."""
    owner, repo, number = key
    await session.execute(
        pg_insert(PullRequest)
        .values(owner=owner, repo=repo, number=number, base_ref=base, head_sha=head)
        .on_conflict_do_nothing()
    )
    pr = await _locked(session, *_is(key))
    assert pr is not None
    if _is_late(pr, event_at):
        await session.commit()
        return None
    ids = {s.id for s in stacks}
    # Stacks whose webhooks have different secrets each authenticate a delivery of their own.
    still_pending = set(pr.pending_stack_ids) if pr.head_sha == head else set()
    pr.base_ref, pr.head_sha, pr.event_at = base, head, event_at or pr.event_at
    pr.stack_ids = sorted(ids | set(pr.stack_ids))
    pr.pending_stack_ids = sorted(ids | still_pending)
    pr.plan_error, pr.plan_attempts = None, 0
    pr.next_plan_at = datetime.now(UTC) + _WEBHOOK_HEAD_START
    await session.commit()
    return pr.id


async def _close(
    session: AsyncSession, key: tuple[str, str, int], event_at: datetime | None
) -> bool:
    """Nothing left to plan. False for an event that came too late (the PR was reopened since)."""
    pr = await _locked(session, *_is(key))
    late = pr is not None and _is_late(pr, event_at)
    if pr is not None and not late:
        pr.pending_stack_ids = []
        pr.event_at = event_at or pr.event_at
    await session.commit()
    return not late


async def end_runs(
    session: AsyncSession, stacks: Iterable[Stack], number: int, *, reason: str
) -> None:
    """Best-effort: end the PR's proposed runs still in flight. A PR number is only unique within
    its repository: scoped to the stacks the delivery authenticated."""
    stack_envs = select(Environment.id).where(Environment.stack_id.in_([s.id for s in stacks]))
    in_flight = (
        (
            await session.execute(
                select(Run).where(
                    Run.environment_id.in_(stack_envs),
                    Run.pr_number == number,
                    Run.vcs_provider == "github",
                    Run.type == RunType.proposed,
                    Run.state.notin_(TERMINAL_STATES),
                )
            )
        )
        .scalars()
        .all()
    )
    for run in in_flight:
        try:
            if run.state in WORKER_EXECUTING_STATES:
                # A worker is planning it: ask that worker to stop (§4.1) — the run ends
                # `canceled` when it reports, never under its feet.
                await request_cancel(session, run, None, reason=reason)
                continue
            await transition(
                session,
                run,
                RunState.canceled,
                actor=RunEventActor.system,
                audit_action="run.canceled",
                audit_context={"reason": reason},
            )
        except ProblemException:
            pass  # raced to terminal — fine
    await session.commit()


async def _changed_files(
    stacks: Sequence[Stack], apps: dict[str, GithubApp], number: int
) -> list[str] | None:
    """The PR's changed files, or None when they can't be known: no credential may read them, or
    there are more than GitHub lists. Raises GithubUnavailable when asking again may work."""
    async with github.client() as http:

        async def read(token: str | None, owner: str, repo: str) -> github.PullFiles:
            return await github.list_pull_files(token, owner, repo, number, http=http)

        try:
            files = await first_accepted(stacks, apps, read)
        except httpx.TransportError as exc:
            raise GithubUnavailable(f"GitHub did not answer ({type(exc).__name__}).") from exc
        except REFUSALS as exc:
            if isinstance(exc, httpx.HTTPStatusError) and not github.refused(exc):
                raise GithubUnavailable(
                    f"GitHub answered HTTP {exc.response.status_code}."
                ) from exc
            _log.warning(
                "pull request files refused: every stack is planned",
                extra={
                    "event": "vcs.files_refused",
                    "pr_number": number,
                    "error": str(exc) or type(exc).__name__,
                },
            )
            return None
        if files is None:  # no token at all: a public repository still answers
            repo = github.parse_owner_repo(stacks[0].repo_url)
            try:
                files = await read(None, *repo) if repo else None
            except httpx.HTTPError:
                files = None
    return files.paths if files is not None and files.complete else None


async def plan(session: AsyncSession, pr_id: uuid.UUID, *, budget: float) -> int:
    """Create the proposed runs the PR still needs for its head: one per environment tracking its
    base branch, in the stacks its files concern — the same test as for a push (§9.6), and like
    there every stack when the files are unknown. All of them or none, in one transaction. While
    GitHub is unavailable the PR stays to plan, and the scheduler comes back to it."""
    pr = await session.get(PullRequest, pr_id, populate_existing=True)
    if pr is None or not pr.pending_stack_ids:
        await session.commit()
        return 0
    head, number, asked = pr.head_sha, pr.number, set(pr.pending_stack_ids)
    stacks = (await session.execute(select(Stack).where(Stack.id.in_(asked)))).scalars().all()
    apps = await load_apps(session, stacks)
    await session.commit()  # no DB transaction held across GitHub

    files: list[str] | None = []
    if stacks:
        try:
            async with asyncio.timeout(budget):
                files = await _changed_files(stacks, apps, number)
        except (GithubUnavailable, TimeoutError) as exc:
            await _defer(session, pr_id, head, exc)
            return 0

    pr = await _locked(session, PullRequest.id == pr_id)
    if pr is None or pr.head_sha != head:  # a newer push took over
        await session.commit()
        return 0
    due = asked & set(pr.pending_stack_ids)  # closed, or planned by someone else, meanwhile
    concerned = [
        s.id
        for s in stacks
        if s.id in due and (files is None or touches_stack(files, s.project_root, s.trigger_paths))
    ]
    envs = (
        await session.execute(
            select(Environment)
            .where(Environment.stack_id.in_(concerned), Environment.branch == pr.base_ref)
            .order_by(Environment.id)
        )
    ).scalars()
    created = 0
    for env in envs.all():
        await trigger_run(
            session,
            env,
            run_type=RunType.proposed,
            triggered_by=TriggeredBy.webhook,
            commit_sha=head,
            pull_request=pr,
            commit=False,
        )
        created += 1
    if due:
        pr.pending_stack_ids = sorted(set(pr.pending_stack_ids) - due)
        pr.plan_attempts = 0
        session.add(VcsOutbox(pull_request_id=pr.id))
    await session.commit()
    return created


async def _defer(session: AsyncSession, pr_id: uuid.UUID, head: str, exc: Exception) -> None:
    pr = await _locked(session, PullRequest.id == pr_id)
    if pr is None or pr.head_sha != head or not pr.pending_stack_ids:
        await session.commit()
        return
    now = datetime.now(UTC)
    pr.plan_attempts += 1
    abandoned = pr.plan_attempts >= get_settings().stackd_outbox_max_attempts
    if abandoned:
        pr.pending_stack_ids = []
        pr.plan_error = _FILES_UNREADABLE
        session.add(VcsOutbox(pull_request_id=pr.id))
    else:
        pr.next_plan_at = outbox.next_attempt_at(
            now, pr.plan_attempts, outbox.retry_after_seconds(exc.__cause__ or exc, now)
        )
    await session.commit()
    _log.log(
        logging.ERROR if abandoned else logging.WARNING,
        "pull request not planned" if abandoned else "pull request plan deferred",
        extra={
            "event": "vcs.plan_abandoned" if abandoned else "vcs.plan_deferred",
            "pull_request_id": str(pr_id),
            "attempt": pr.plan_attempts,
            "error": str(exc) or type(exc).__name__,
        },
    )


async def plan_due(session: AsyncSession, now: datetime, *, limit: int = 20) -> int:
    """Scheduler task (advisory-locked): plan the pull requests a webhook could not."""
    due = (
        await session.execute(
            select(PullRequest.id, PullRequest.head_sha)
            .where(text("pending_stack_ids <> '{}'"), PullRequest.next_plan_at <= now)
            .order_by(PullRequest.next_plan_at)
            .limit(limit)
        )
    ).all()
    await session.commit()
    for pr_id, head in due:
        try:
            await plan(session, pr_id, budget=_SCHEDULER_BUDGET)
        except Exception as exc:  # one pull request never holds back the others
            await session.rollback()
            await _defer(session, pr_id, head, exc)
    return len(due)
