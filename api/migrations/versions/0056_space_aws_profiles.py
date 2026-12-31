"""named AWS profiles of a space; default roles of a cloud integration optional (SPECS §10.6)

Revision ID: 0056
Revises: 0055
Create Date: 2026-12-31
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "0056"
down_revision: str | None = "0055"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_ROLES = ("plan_role_arn", "apply_role_arn")


def upgrade() -> None:
    op.add_column(
        "spaces",
        sa.Column("aws_profiles", JSONB(), nullable=False, server_default=sa.text("'{}'::jsonb")),
    )
    for column in _ROLES:
        op.alter_column("cloud_integrations", column, existing_type=sa.String(), nullable=True)
    # The API's rule (app.oidc.profiles), kept by the database too: the default roles go together,
    # and an integration without them defines at least one profile.
    op.create_check_constraint(
        "ck_cloud_integrations_default_roles",
        "cloud_integrations",
        "(plan_role_arn IS NULL) = (apply_role_arn IS NULL)"
        " AND (plan_role_arn IS NOT NULL OR profiles <> '{}'::jsonb)",
    )


def downgrade() -> None:
    op.drop_constraint("ck_cloud_integrations_default_roles", "cloud_integrations", type_="check")
    # The previous schema cannot hold an integration without default roles; like the space's
    # profiles, it does not survive the downgrade.
    op.execute("DELETE FROM cloud_integrations WHERE plan_role_arn IS NULL")
    for column in _ROLES:
        op.alter_column("cloud_integrations", column, existing_type=sa.String(), nullable=False)
    op.drop_column("spaces", "aws_profiles")
