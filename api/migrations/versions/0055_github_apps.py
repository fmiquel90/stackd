"""GitHub App connections (SPECS §18.2): github_apps, stacks.module_repos, auth kind 'github_app'

Revision ID: 0055
Revises: 0054
Create Date: 2026-12-31
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import ARRAY, UUID

revision: str = "0055"
down_revision: str | None = "0054"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # PG12+ allows ADD VALUE inside a transaction as long as the value is not used in it.
    op.execute("ALTER TYPE repo_auth_kind ADD VALUE IF NOT EXISTS 'github_app'")
    op.create_table(
        "github_apps",
        sa.Column("id", UUID(as_uuid=True), primary_key=True, server_default=sa.text("uuidv7()")),
        sa.Column(
            "space_id",
            UUID(as_uuid=True),
            sa.ForeignKey("spaces.id", ondelete="RESTRICT"),
            nullable=True,
        ),
        sa.Column("app_id", sa.BigInteger(), nullable=False, unique=True),
        sa.Column("slug", sa.String(), nullable=False),
        sa.Column("owner_login", sa.String(), nullable=False),
        sa.Column("html_url", sa.String(), nullable=False),
        sa.Column("private_key_encrypted", sa.LargeBinary(), nullable=False),
        sa.Column("webhook_secret_encrypted", sa.LargeBinary(), nullable=True),
        sa.Column("installation_id", sa.BigInteger(), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
    )
    op.create_index(
        "uq_github_apps_owner_login",
        "github_apps",
        [sa.text("lower(owner_login)")],
        unique=True,
    )
    op.add_column(
        "stacks",
        sa.Column("module_repos", ARRAY(sa.String()), nullable=False, server_default="{}"),
    )


def downgrade() -> None:
    # The enum value 'github_app' is left in place (PG can't drop an enum value): the stacks using
    # it lose their credential with the table, so they go back to `none`.
    op.execute("UPDATE stacks SET repo_auth_kind = 'none' WHERE repo_auth_kind = 'github_app'")
    op.drop_column("stacks", "module_repos")
    op.drop_table("github_apps")
