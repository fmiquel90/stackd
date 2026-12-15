"""cloud integrations: state backend identity (SPECS §10.6)

Revision ID: 0049
Revises: 0048
Create Date: 2026-11-28
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0049"
down_revision: str | None = "0048"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("cloud_integrations", sa.Column("state_profile", sa.String(), nullable=True))
    # The state profile names one of the integration's profiles (validated by the API; the
    # constraint keeps a hand-written row from pointing the backend at a profile the worker
    # would not generate).
    op.create_check_constraint(
        "ck_cloud_integrations_state_profile_in_profiles",
        "cloud_integrations",
        "state_profile IS NULL OR profiles ? state_profile",
    )


def downgrade() -> None:
    op.drop_constraint(
        "ck_cloud_integrations_state_profile_in_profiles", "cloud_integrations", type_="check"
    )
    op.drop_column("cloud_integrations", "state_profile")
