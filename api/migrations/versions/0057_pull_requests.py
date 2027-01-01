"""pull requests: one comment and one status for all of a PR's plans (SPECS §18)

Revision ID: 0057
Revises: 0056
Create Date: 2027-01-01
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import ARRAY, UUID

revision: str = "0057"
down_revision: str | None = "0056"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _timestamp(name: str, *, nullable: bool = False) -> sa.Column[sa.DateTime]:
    default = None if nullable else sa.func.now()
    return sa.Column(name, sa.DateTime(timezone=True), nullable=nullable, server_default=default)


def upgrade() -> None:
    op.create_table(
        "pull_requests",
        sa.Column("id", UUID(as_uuid=True), primary_key=True, server_default=sa.text("uuidv7()")),
        sa.Column("owner", sa.String(), nullable=False),
        sa.Column("repo", sa.String(), nullable=False),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("base_ref", sa.String(), nullable=False),
        sa.Column("head_sha", sa.String(), nullable=False),
        _timestamp("event_at", nullable=True),
        sa.Column("stack_ids", ARRAY(UUID(as_uuid=True)), nullable=False, server_default="{}"),
        sa.Column(
            "pending_stack_ids", ARRAY(UUID(as_uuid=True)), nullable=False, server_default="{}"
        ),
        sa.Column("plan_attempts", sa.Integer(), nullable=False, server_default="0"),
        _timestamp("next_plan_at"),
        sa.Column("plan_error", sa.String(), nullable=True),
        sa.Column("comment_id", sa.BigInteger(), nullable=True),
        _timestamp("created_at"),
        _timestamp("updated_at"),
        sa.UniqueConstraint("owner", "repo", "number", name="uq_pull_requests_owner_repo_number"),
    )
    op.create_index(
        "ix_pull_requests_to_plan",
        "pull_requests",
        ["next_plan_at"],
        postgresql_where=sa.text("pending_stack_ids <> '{}'"),
    )
    op.add_column(
        "runs",
        sa.Column(
            "pull_request_id",
            UUID(as_uuid=True),
            sa.ForeignKey("pull_requests.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.create_index(
        "ix_runs_pull_request_id",
        "runs",
        ["pull_request_id"],
        postgresql_where=sa.text("pull_request_id IS NOT NULL"),
    )
    op.drop_column("runs", "vcs_comment_id")  # the comment is the pull request's now
    op.add_column(
        "vcs_outbox",
        sa.Column(
            "pull_request_id",
            UUID(as_uuid=True),
            sa.ForeignKey("pull_requests.id", ondelete="CASCADE"),
            nullable=True,
        ),
    )
    for column, type_ in (("run_id", UUID(as_uuid=True)), ("to_state", sa.String())):
        op.alter_column("vcs_outbox", column, existing_type=type_, nullable=True)
    op.create_check_constraint(
        "ck_vcs_outbox_one_subject", "vcs_outbox", "num_nonnulls(run_id, pull_request_id) = 1"
    )


def downgrade() -> None:
    op.drop_constraint("ck_vcs_outbox_one_subject", "vcs_outbox", type_="check")
    op.execute("DELETE FROM vcs_outbox WHERE run_id IS NULL")
    for column, type_ in (("run_id", UUID(as_uuid=True)), ("to_state", sa.String())):
        op.alter_column("vcs_outbox", column, existing_type=type_, nullable=False)
    op.drop_column("vcs_outbox", "pull_request_id")
    op.add_column("runs", sa.Column("vcs_comment_id", sa.BigInteger(), nullable=True))
    op.drop_index("ix_runs_pull_request_id", table_name="runs")
    op.drop_column("runs", "pull_request_id")
    op.drop_table("pull_requests")
