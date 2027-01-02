"""What a pull request shows of its plans (SPECS §18.4): one commit status and one comment, both
worked out from every run of its head. Text only, no I/O."""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass

from app.enums import RunState
from app.models.environment import Environment
from app.models.pull_request import PullRequest
from app.models.run import Run
from app.models.stack import Stack
from app.notifications.dispatcher import run_url

CONTEXT = "stackd/plan"
_MAX_BODY = 60_000  # GitHub refuses a comment over 65 536 characters
_MAX_ERROR = 200

# An environment's outcome, the most pressing first: the order of the comment's rows.
FAILED, CANCELED, CHANGES, RUNNING, NO_CHANGE = (
    "failed",
    "canceled",
    "with changes",
    "in progress",
    "without resource changes",
)
_ORDER = (FAILED, CANCELED, CHANGES, RUNNING, NO_CHANGE)


@dataclass(frozen=True)
class Plan:
    """One environment and the latest run of the reported commit there."""

    run: Run
    env: Environment
    stack: Stack

    @property
    def name(self) -> str:
        return f"{self.stack.name}/{self.env.name}"

    @property
    def outcome(self) -> str:
        if self.run.state == RunState.failed:
            return FAILED
        if self.run.state in (RunState.canceled, RunState.discarded):
            return CANCELED
        if self.run.state != RunState.finished:
            return RUNNING
        counts = self.run.plan_summary
        # No summary: nothing says the plan is empty.
        return NO_CHANGE if counts is not None and not any(counts.values()) else CHANGES


def _incomplete(plans: Sequence[Plan]) -> str:
    """What the status adds when environments were planned without some of their secrets (§13)."""
    count = sum(1 for p in plans if p.run.withheld_secrets)
    which = f"{count} " if len(plans) > 1 else ""
    return f" ({which}planned without secrets)" if count else ""


def _ordered(plans: Sequence[Plan]) -> list[Plan]:
    return sorted(plans, key=lambda p: (_ORDER.index(p.outcome), p.name))


def _counts(run: Run) -> str:
    counts = run.plan_summary or {}
    text = f"+{counts.get('add', 0)} ~{counts.get('change', 0)} -{counts.get('destroy', 0)}"
    others = [
        f"{n} {name.replace('_', ' ')}"
        for name, n in counts.items()
        if n and name not in ("add", "change", "destroy")
    ]
    return ", ".join([text, *others])


def _tally(plans: Sequence[Plan]) -> str:
    outcomes = Counter(p.outcome for p in plans)
    return ", ".join(f"{outcomes[o]} {o}" for o in _ORDER if outcomes[o])


def status(pr: PullRequest, head: str, plans: Sequence[Plan]) -> tuple[str, str, str | None]:
    """The commit status: (state, description, target URL). It is a success only once every
    environment is planned; one failure is enough to fail it."""
    url = run_url(_ordered(plans)[0].run.id) if plans else None
    outcomes = {p.outcome for p in plans}
    if head != pr.head_sha:
        if outcomes & {CANCELED, RUNNING}:
            return "error", "Superseded by a newer commit", url
    elif pr.plan_error:
        return "error", pr.plan_error, url
    if FAILED in outcomes:
        return "failure", _tally(plans) + _incomplete(plans), url
    if RUNNING in outcomes or (pr.pending_stack_ids and head == pr.head_sha):
        return "pending", _tally(plans) or "Reading the changed files", url
    if CANCELED in outcomes:
        return "error", _tally(plans), url
    if not plans:
        return "success", "No stack concerned", url
    result = _counts(plans[0].run) if len(plans) == 1 else _tally(plans)
    return "success", result + _incomplete(plans), url


def _cell(text: str) -> str:
    """Text that stays in its table cell and is not read as Markdown or as a mention."""
    flat = re.sub(r"\s+", " ", text).replace("`", "'").replace("|", "\\|").strip()
    return f"`{flat}`"


def _row(plan: Plan) -> str:
    run = plan.run
    if plan.outcome == FAILED:
        error = run.error or ""
        result = "**Failed**" + (f" {_cell(error[:_MAX_ERROR])}" if error else "")
    elif plan.outcome == CANCELED:
        result = "Canceled"
    elif plan.outcome == RUNNING:
        result = "Queued" if run.state == RunState.queued else "Planning…"
    else:
        result = _cell(_counts(run)) if run.plan_summary is not None else "Planned"
    if run.used_mocks:
        result += " ⚠ used mocks"
    if missing := len(run.withheld_secrets):
        result += f" ⚠ without {missing} secret{'s' if missing > 1 else ''}"
    url = run_url(run.id)
    return f"| {_cell(plan.name)} | {_cell(plan.env.tier)} | {result} | [Open run]({url}) |"


_INCOMPLETE = (
    "⚠ A pull request's plan gets no secret. Where one is missing, it can fail, or show changes "
    "that are not real. The plan made after the merge gets them all: read that one before you "
    "confirm it."
)
_HEADER = "| Environment | Tier | Plan | Run |\n|---|---|---|---|"


def comment(pr: PullRequest, plans: Sequence[Plan]) -> str:
    """The comment: a table of the environments, those without change folded away."""
    lines = [f"**StackD — plan of `{pr.head_sha[:7]}`**", ""]
    if pr.plan_error:
        return "\n".join([*lines, pr.plan_error])
    if not plans:
        pending = "Reading the changed files…" if pr.pending_stack_ids else None
        return "\n".join([*lines, pending or "No stack is concerned by the changed files."])
    count = len(plans)
    lines += [f"{count} environment{'s' if count > 1 else ''}: {_tally(plans)}."]
    if _incomplete(plans):
        lines += ["", _INCOMPLETE]

    size = sum(len(line) + 1 for line in lines)
    shown: list[tuple[Plan, str]] = []
    for plan in _ordered(plans):
        row = _row(plan)
        size += len(row) + 1
        if size > _MAX_BODY:
            break
        shown.append((plan, row))
    main = [row for plan, row in shown if plan.outcome != NO_CHANGE]
    folded = [row for plan, row in shown if plan.outcome == NO_CHANGE]
    if main:
        lines += ["", _HEADER, *main]
    if folded:
        summary = f"<details><summary>{len(folded)} {NO_CHANGE}</summary>"
        lines += ["", summary, "", _HEADER, *folded, "", "</details>"]
    if len(shown) < count:
        lines += ["", f"And {count - len(shown)} more, listed in StackD."]
    return "\n".join(lines)
