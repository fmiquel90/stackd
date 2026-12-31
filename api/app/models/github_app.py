from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import BigInteger, ForeignKey, Index, LargeBinary, String, func
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base, created_at_col, pk_uuid, updated_at_col


class GithubApp(Base):
    """A connection to one GitHub account (SPECS §18.2): the private GitHub App Stackd registered
    there through the manifest flow. A private App can only be installed on the account that owns
    it, so an App has at most one installation, and an account at most one App."""

    __tablename__ = "github_apps"

    id: Mapped[uuid.UUID] = pk_uuid()
    # The space whose stacks may use the connection; null = every space.
    space_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("spaces.id", ondelete="RESTRICT"), default=None
    )
    app_id: Mapped[int] = mapped_column(BigInteger, unique=True)
    slug: Mapped[str] = mapped_column(String)
    owner_login: Mapped[str] = mapped_column(String)
    html_url: Mapped[str] = mapped_column(String)
    private_key_encrypted: Mapped[bytes] = mapped_column(LargeBinary)
    webhook_secret_encrypted: Mapped[bytes | None] = mapped_column(LargeBinary, default=None)
    # Null until the App is installed on its account, and again once uninstalled or suspended.
    installation_id: Mapped[int | None] = mapped_column(BigInteger, default=None)
    created_at: Mapped[datetime] = created_at_col()
    updated_at: Mapped[datetime] = updated_at_col()


# GitHub logins are case-insensitive.
Index("uq_github_apps_owner_login", func.lower(GithubApp.owner_login), unique=True)
