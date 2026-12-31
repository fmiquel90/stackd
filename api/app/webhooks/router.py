from __future__ import annotations

import hashlib
import hmac
import json
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, Request
from sqlalchemy import ColumnElement, SQLColumnExpression, case, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.crypto import decrypt
from app.db import get_session
from app.enums import TERMINAL_STATES, RepoAuthKind, RunEventActor, RunState, RunType, TriggeredBy
from app.errors import ProblemException
from app.github_app.client import find_installation
from app.github_app.connections import app_key, covers, github_repo
from app.github_app.service import record_installation
from app.logging import get_logger
from app.models.environment import Environment
from app.models.github_app import GithubApp
from app.models.run import Run
from app.models.stack import Stack
from app.observability import metrics
from app.ratelimit import rate_limit
from app.runs.service import trigger_run
from app.runs.transition import transition
from app.stacks.access import load_apps
from app.stacks.paths import touches_stack
from app.webhooks.replay import MAX_DELIVERY_ID_LENGTH, record_delivery

router = APIRouter(prefix="/api/v1/webhooks", tags=["webhooks"])
DbSession = Annotated[AsyncSession, Depends(get_session)]
_log = get_logger("stackd.webhooks")


def _normalize(url: str) -> str:
    return url.removesuffix(".git").rstrip("/")


def _normalized_sql(url: SQLColumnExpression[str]) -> ColumnElement[str]:
    """`_normalize`, in SQL."""
    stripped = case((func.right(url, 4) == ".git", func.left(url, -4)), else_=url)
    return func.rtrim(stripped, "/")


async def _candidate_stacks(session: AsyncSession, payload: dict) -> list[Stack]:
    repo = payload.get("repository", {})
    urls = {
        _normalize(u)
        for u in (
            repo.get("clone_url"),
            repo.get("html_url"),
            repo.get("ssh_url"),
            repo.get("git_url"),
        )
        if u
    }
    if not urls:
        return []
    return list(
        (
            await session.execute(
                select(Stack).where(
                    _normalized_sql(Stack.repo_url).in_(urls),
                    or_(
                        Stack.webhook_secret_encrypted.is_not(None),
                        Stack.repo_auth_kind == RepoAuthKind.github_app,
                    ),
                )
            )
        )
        .scalars()
        .all()
    )


def _verify(secret: str, body: bytes, signature: str | None) -> bool:
    if not signature or not signature.startswith("sha256="):
        return False
    expected = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature.removeprefix("sha256="))


def _authenticates(
    stack: Stack, apps: dict[str, GithubApp], body: bytes, signature: str | None
) -> bool:
    """Whether the delivery is signed for this stack. One that uses the GitHub App (§18.2) accepts
    the App's secret alone — a repository webhook left over from before would otherwise trigger
    every run twice —, any other its own (§3.1)."""
    if stack.repo_auth_kind == RepoAuthKind.github_app:
        # The App of the account in the stack's own URL: never one the payload names.
        repo = github_repo(stack.repo_url)
        app = apps.get(repo[0].lower()) if repo else None
        secret = app.webhook_secret_encrypted if app and covers(app, stack.space_id) else None
    else:
        secret = stack.webhook_secret_encrypted
    return secret is not None and _verify(decrypt(secret), body, signature)


async def _installation_event(
    session: AsyncSession, payload: dict[str, Any], body: bytes, signature: str | None
) -> dict[str, int]:
    """The App was installed, uninstalled, suspended or resumed on its account (§18.2)."""
    installation = payload.get("installation") or {}
    app_id = installation.get("app_id")
    app = (
        (
            await session.execute(select(GithubApp).where(GithubApp.app_id == app_id))
        ).scalar_one_or_none()
        if isinstance(app_id, int)
        else None
    )
    if app is None:
        metrics.webhook_total.labels(result="no_match").inc()
        return {"matched": 0}
    if app.webhook_secret_encrypted is None or not _verify(
        decrypt(app.webhook_secret_encrypted), body, signature
    ):
        metrics.webhook_total.labels(result="rejected").inc()
        raise ProblemException(401, "Webhook rejected", "Invalid HMAC signature.")
    # The event only says that something changed: GitHub is asked what is true now, so a late or
    # replayed delivery can't bring back an old installation.
    key = app_key(app)
    await session.commit()
    await record_installation(session, app.id, await find_installation(key), actor=None)
    await session.commit()
    metrics.webhook_total.labels(result="accepted").inc()
    return {"matched": 1}


def _is_zero_sha(sha: str) -> bool:
    return bool(sha) and not sha.strip("0")


def _changed_paths(payload: dict[str, Any]) -> list[str]:
    """Every path a push touched. A rename is listed as its old path removed and its new path added,
    so both count: a file moved out of the stack still concerns it."""
    changed: list[str] = []
    for commit in payload.get("commits", []):
        for key in ("added", "modified", "removed"):
            changed.extend(commit.get(key, []))
    return changed


def _push_concerns(changed: list[str], stack: Stack) -> bool:
    if not changed:
        return True  # no file info → be conservative and run
    return touches_stack(changed, stack.project_root, stack.trigger_paths)


@router.post("/github", dependencies=[Depends(rate_limit("webhook", per_minute=120, burst=40))])
async def github_webhook(
    request: Request,
    session: DbSession,
    x_github_event: Annotated[str | None, Header()] = None,
    x_hub_signature_256: Annotated[str | None, Header()] = None,
    x_github_delivery: Annotated[str | None, Header()] = None,
) -> dict:
    body = await request.body()
    try:
        payload = json.loads(body)
    except json.JSONDecodeError as exc:
        raise ProblemException(400, "Bad request", "Body is not valid JSON.") from exc
    if x_github_event == "installation":
        return await _installation_event(session, payload, body, x_hub_signature_256)
    candidates = await _candidate_stacks(session, payload)
    if not candidates:
        metrics.webhook_total.labels(result="no_match").inc()
        return {"matched": 0}

    # Each stack owns its secret (§3.1), or relies on its App's (§18.2): verify per stack and act
    # only on those that authenticate, never trusting one stack's signature for another
    # (cross-space trigger).
    apps = await load_apps(session, candidates)
    stacks = [s for s in candidates if _authenticates(s, apps, body, x_hub_signature_256)]
    if not stacks:
        metrics.webhook_total.labels(result="rejected").inc()
        _log.warning(
            "webhook rejected",
            extra={"event": "webhook.rejected", "reason": "bad_hmac", "stacks": len(candidates)},
        )
        raise ProblemException(
            401, "Webhook rejected", "Invalid HMAC signature. Check the secret in Settings."
        )

    # Anti-replay (§13): an authenticated delivery is acted on once per `X-GitHub-Delivery` id
    # within the replay window. Recorded only once the HMAC passed (an unauthenticated caller can't
    # burn an id), in this request's transaction (a delivery that fails is not recorded).
    if not x_github_delivery or len(x_github_delivery) > MAX_DELIVERY_ID_LENGTH:
        metrics.webhook_total.labels(result="rejected").inc()
        raise ProblemException(
            400, "Webhook rejected", "Missing or invalid X-GitHub-Delivery header."
        )
    if not await record_delivery(session, x_github_delivery):
        metrics.webhook_total.labels(result="duplicate").inc()
        _log.warning(
            "webhook duplicate ignored",
            extra={"event": "webhook.duplicate", "delivery": x_github_delivery},
        )
        return {"matched": len(stacks), "triggered": 0, "duplicate": True}

    triggered = 0
    if x_github_event == "push":
        branch = payload.get("ref", "").removeprefix("refs/heads/")
        after = payload.get("after")
        # A push that deletes the branch has an all-zero `after`: no head to record, nothing to run.
        deleted = payload.get("deleted") is True or (isinstance(after, str) and _is_zero_sha(after))
        # Staleness (§9.6): head_sha always advances, even when no run is triggered. A deleted
        # branch has no head any more, so nothing to be behind; stamped now so a poll that read the
        # old head meanwhile doesn't restore it.
        head: dict[str, str | None] = (
            {"head_sha": None, "commits_ahead": None, "affects_project_root": None}
            if deleted
            else {"head_sha": after}
        )
        now = datetime.now(UTC)
        changed = _changed_paths(payload)
        for stack in stacks:
            # Guarded on the pushed branch when written, so an env re-pointed meanwhile gets
            # neither this head nor a run; the row lock it takes keeps them on it until commit.
            env_ids = (
                (
                    await session.execute(
                        update(Environment)
                        .where(Environment.stack_id == stack.id, Environment.branch == branch)
                        .values(head_updated_at=now, **head)
                        .returning(Environment.id)
                        .execution_options(synchronize_session=False)
                    )
                )
                .scalars()
                .all()
            )
            if deleted or not env_ids or not _push_concerns(changed, stack):
                continue
            envs = (
                (await session.execute(select(Environment).where(Environment.id.in_(env_ids))))
                .scalars()
                .all()
            )
            for env in envs:
                await trigger_run(
                    session,
                    env,
                    run_type=RunType.tracked,
                    triggered_by=TriggeredBy.webhook,
                    commit_sha=after,
                )
                triggered += 1
        await session.commit()

    elif x_github_event == "pull_request":
        action = payload.get("action")
        pr = payload.get("pull_request", {})
        pr_number = payload.get("number") or pr.get("number")
        if action in ("opened", "synchronize", "reopened"):
            base_branch = pr.get("base", {}).get("ref")
            head_sha = pr.get("head", {}).get("sha")
            for stack in stacks:
                envs = (
                    (
                        await session.execute(
                            select(Environment).where(
                                Environment.stack_id == stack.id, Environment.branch == base_branch
                            )
                        )
                    )
                    .scalars()
                    .all()
                )
                for env in envs:
                    # PR → proposed (plan-only) run (§5 / §13), tagged for VCS post-back (§18).
                    run = await trigger_run(
                        session,
                        env,
                        run_type=RunType.proposed,
                        triggered_by=TriggeredBy.webhook,
                        commit_sha=head_sha,
                    )
                    run.pr_number = pr_number
                    run.vcs_provider = "github"
                    run.vcs_head_sha = head_sha
                    triggered += 1
            await session.commit()
        elif action == "closed" and pr_number is not None:
            # Best-effort: cancel still-in-flight proposed runs for this PR (§18). A PR number is
            # only unique within its repository: scope to the stacks this delivery authenticated.
            stack_envs = select(Environment.id).where(
                Environment.stack_id.in_([stack.id for stack in stacks])
            )
            stale = (
                (
                    await session.execute(
                        select(Run).where(
                            Run.environment_id.in_(stack_envs),
                            Run.pr_number == pr_number,
                            Run.vcs_provider == "github",
                            Run.type == RunType.proposed,
                            Run.state.notin_(TERMINAL_STATES),
                        )
                    )
                )
                .scalars()
                .all()
            )
            from app.enums import WORKER_EXECUTING_STATES
            from app.runs.service import request_cancel

            for run in stale:
                try:
                    if run.state in WORKER_EXECUTING_STATES:
                        # A worker is planning it: ask that worker to stop (§4.1) — the run ends
                        # `canceled` when it reports, never under its feet.
                        await request_cancel(session, run, None, reason="pr_closed")
                        continue
                    await transition(
                        session,
                        run,
                        RunState.canceled,
                        actor=RunEventActor.system,
                        audit_action="run.canceled",
                        audit_context={"reason": "pr_closed"},
                    )
                except ProblemException:
                    pass  # raced to terminal — fine
            await session.commit()

    await session.commit()  # the delivery id, for an event that changed nothing else (anti-replay)
    metrics.webhook_total.labels(result="accepted").inc()
    _log.info(
        "webhook processed",
        extra={
            "event": "webhook.received",
            "github_event": x_github_event,
            "matched": len(stacks),
            "triggered": triggered,
        },
    )
    return {"matched": len(stacks), "triggered": triggered}
