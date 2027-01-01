from __future__ import annotations

import asyncio
import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime

import httpx
from sqlalchemy import func, or_, select, tuple_, update
from sqlalchemy.ext.asyncio import AsyncSession

from app import outbox
from app.config import get_settings
from app.logging import get_logger
from app.models.environment import Environment
from app.models.github_app import GithubApp
from app.models.pull_request import PullRequest
from app.models.run import Run
from app.models.stack import Stack
from app.models.vcs import VcsOutbox
from app.observability.metrics import outbox_dead_letters
from app.stacks.access import load_apps
from app.vcs import github, report
from app.vcs.credentials import first_accepted

_log = get_logger("stackd.vcs")
_POST_CONCURRENCY = 4  # repositories posted back at once (one repository's reports go in turn)
_POST_BUDGET = 30.0  # one report's post-back: the commit status, then the PR comment


@dataclass
class _Row:
    id: uuid.UUID
    run_id: uuid.UUID | None
    to_state: str | None
    attempt: int


@dataclass
class _Report:
    """One commit of a pull request to report on, and the outbox rows that say so."""

    pr: PullRequest
    head: str
    row_ids: set[uuid.UUID]
    plans: list[report.Plan] = field(default_factory=list)
    stacks: list[Stack] = field(default_factory=list)
    done: bool = False
    retry_after: float | None = None


async def _load_reports(session: AsyncSession, rows: Sequence[_Row]) -> list[_Report]:
    """The reports the claimed rows ask for, with every other unsent row that asks for the same
    ones: a pull request with 200 runs is posted once per drain, not once per transition. The rows
    are read before the runs, so a row answered here is always one whose state is in the report."""
    subject = func.coalesce(VcsOutbox.pull_request_id, Run.pull_request_id)
    asked = (
        select(subject)
        .select_from(VcsOutbox)
        .outerjoin(Run, Run.id == VcsOutbox.run_id)
        .where(VcsOutbox.id.in_([r.id for r in rows]))
    )
    pr_ids = {pr_id for pr_id in (await session.execute(asked)).scalars() if pr_id}
    if not pr_ids:
        return []
    unsent = (
        await session.execute(
            select(VcsOutbox.id, subject, Run.vcs_head_sha)
            .outerjoin(Run, Run.id == VcsOutbox.run_id)
            .where(
                VcsOutbox.sent_at.is_(None),
                or_(VcsOutbox.pull_request_id.in_(pr_ids), Run.pull_request_id.in_(pr_ids)),
            )
        )
    ).all()
    prs = {
        pr.id: pr
        for pr in (
            await session.execute(select(PullRequest).where(PullRequest.id.in_(pr_ids)))
        ).scalars()
    }
    reports: dict[tuple[uuid.UUID, str], _Report] = {}
    for row_id, pr_id, run_head in unsent:
        pr = prs.get(pr_id)
        if pr is None:
            continue
        head = run_head or pr.head_sha
        reports.setdefault((pr_id, head), _Report(pr, head, set())).row_ids.add(row_id)

    triples = (
        await session.execute(
            select(Run, Environment, Stack)
            .join(Environment, Environment.id == Run.environment_id)
            .join(Stack, Stack.id == Environment.stack_id)
            .where(tuple_(Run.pull_request_id, Run.vcs_head_sha).in_(list(reports)))
            .order_by(Run.created_at, Run.id)
        )
    ).all()
    latest: dict[tuple[uuid.UUID, str], dict[uuid.UUID, report.Plan]] = {}
    for run, env, stack in triples:  # a reopened PR is planned again: the last run counts
        latest.setdefault((run.pull_request_id, run.vcs_head_sha), {})[env.id] = report.Plan(
            run, env, stack
        )
    stack_ids = {stack_id for pr in prs.values() for stack_id in pr.stack_ids}
    stacks = {
        s.id: s
        for s in (await session.execute(select(Stack).where(Stack.id.in_(stack_ids)))).scalars()
    }
    for key, item in reports.items():
        item.plans = list(latest.get(key, {}).values())
        item.stacks = [stacks[i] for i in item.pr.stack_ids if i in stacks]
    return list(reports.values())


async def _post(
    item: _Report,
    apps: dict[str, GithubApp],
    comment_ids: dict[uuid.UUID, int],
    http: httpx.AsyncClient,
) -> None:
    pr = item.pr

    async def post(token: str, owner: str, repo: str) -> None:
        state, description, url = report.status(pr, item.head, item.plans)
        await github.set_status(
            token,
            owner,
            repo,
            item.head,
            state=state,
            target_url=url,
            context=report.CONTEXT,
            description=description,
            http=http,
        )
        comment_id = comment_ids.get(pr.id, pr.comment_id)
        # The comment follows the head. A PR that concerns no stack gets none, unless an earlier
        # commit did: what it says would then be out of date.
        if item.head == pr.head_sha and (item.plans or comment_id):
            comment_ids[pr.id] = await github.upsert_comment(
                token, owner, repo, pr.number, report.comment(pr, item.plans), comment_id, http=http
            )

    try:
        async with asyncio.timeout(_POST_BUDGET):
            # No credential to post with (none, or deploy keys): the report is dropped.
            await first_accepted(item.stacks, apps, post)
        item.done = True
    except Exception as exc:  # external API — never crash the drain
        item.retry_after = outbox.retry_after_seconds(exc, datetime.now(UTC))
        _log.warning(
            "vcs post-back failed",
            extra={
                "event": "vcs.failed",
                "pull_request_id": str(pr.id),
                "pr_number": pr.number,
                "error": str(exc) or type(exc).__name__,  # InvalidTag has no message
            },
        )


async def dispatch_vcs(session: AsyncSession, now: datetime, *, limit: int = 20) -> int:
    """Drain the due rows of the VCS outbox (same shape as the notification dispatcher, §7.5):
    claim a batch + bump attempts + push `next_attempt_at` by the backoff (locked, brief), post one
    commit status + one comment per pull request (§18.4) with no DB txn held, then mark sent and
    persist any new comment id. One repository's reports are posted one at a time (GitHub asks for
    serial requests per token); different repositories' at most `_POST_CONCURRENCY` at once.
    At-least-once; advisory-locked to stay single.

    A report is read from the runs when it is posted, never from the row: a late retry can't roll
    the status back."""
    max_attempts = get_settings().stackd_outbox_max_attempts
    claimed = (
        (
            await session.execute(
                select(VcsOutbox)
                .where(
                    VcsOutbox.sent_at.is_(None),
                    VcsOutbox.attempts < max_attempts,
                    VcsOutbox.next_attempt_at <= now,
                )
                .order_by(VcsOutbox.next_attempt_at, VcsOutbox.created_at)
                .limit(limit)
                .with_for_update(skip_locked=True)
            )
        )
        .scalars()
        .all()
    )
    if not claimed:
        return 0
    rows: list[_Row] = []
    for r in claimed:
        r.attempts += 1
        r.next_attempt_at = outbox.next_attempt_at(now, r.attempts)
        rows.append(_Row(r.id, r.run_id, r.to_state, r.attempts))
    await session.commit()

    reports = await _load_reports(session, rows)
    apps = await load_apps(session, {s.id: s for item in reports for s in item.stacks}.values())
    # End the read txn before any HTTP so no pooled connection idles in transaction across the
    # batch. Commit, not rollback (which would expire the rows): with expire_on_commit=False the
    # loaded rows stay usable — plain columns only, no relationship to lazy-load.
    await session.commit()

    # The PRs' comment ids, as they are created: a batch can hold two reports of one PR.
    comment_ids: dict[uuid.UUID, int] = {}
    by_repo: dict[tuple[str, str], list[_Report]] = {}
    for item in reports:
        by_repo.setdefault((item.pr.owner, item.pr.repo), []).append(item)
    bound = asyncio.Semaphore(_POST_CONCURRENCY)

    async def _post_repo(items: list[_Report], http: httpx.AsyncClient) -> None:
        async with bound:
            for item in items:
                await _post(item, apps, comment_ids, http)

    # One pooled client for the whole batch — post-backs reuse its pooled TLS connections.
    async with github.client() as http:
        await asyncio.gather(*(_post_repo(items, http) for items in by_repo.values()))

    asked_by = {row_id: item for item in reports for row_id in item.row_ids}
    # A run of no pull request known here (deleted, or from before migration 0057): dropped.
    done = [row.id for row in rows if row.id not in asked_by]
    for item in reports:
        if item.done:
            done.extend(item.row_ids)
        else:  # the rows not claimed this time wait with the others, or they'd retry at once
            attempt = max((r.attempt for r in rows if r.id in item.row_ids), default=1)
            await session.execute(
                update(VcsOutbox)
                .where(VcsOutbox.id.in_(item.row_ids))
                .values(
                    next_attempt_at=outbox.next_attempt_at(
                        datetime.now(UTC), attempt, item.retry_after
                    )
                )
            )
    for row in rows:
        failed = asked_by.get(row.id)
        if failed is None or failed.done or row.attempt < max_attempts:
            continue
        outbox_dead_letters.labels(outbox="vcs").inc()
        _log.error(
            "vcs post-back abandoned after its last attempt",
            extra={
                "event": "vcs.dead_lettered",
                "outbox_id": str(row.id),
                "pull_request_id": str(failed.pr.id),
                "run_id": str(row.run_id) if row.run_id else None,
                "state": row.to_state,
                "attempts": row.attempt,
            },
        )
    if done:
        await session.execute(update(VcsOutbox).where(VcsOutbox.id.in_(done)).values(sent_at=now))
    for pr_id, comment_id in comment_ids.items():
        await session.execute(
            update(PullRequest).where(PullRequest.id == pr_id).values(comment_id=comment_id)
        )
    await session.commit()
    return len(rows)
