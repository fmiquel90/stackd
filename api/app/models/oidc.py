from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import Enum, ForeignKey, Integer, LargeBinary, String, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base, created_at_col, pk_uuid, updated_at_col
from app.enums import CloudProvider, OidcKeyStatus


class OidcSigningKey(Base):
    """Issuer signing key (SPECS §3.11). Rotation keeps `retiring` keys in the JWKS."""

    __tablename__ = "oidc_signing_keys"

    id: Mapped[uuid.UUID] = pk_uuid()
    kid: Mapped[str] = mapped_column(String, unique=True)
    algorithm: Mapped[str] = mapped_column(String, default="RS256")
    public_jwk: Mapped[dict] = mapped_column(JSONB)
    # Exactly one of the two (§3.11): a local key, AES-GCM encrypted; or a KMS key, by ARN — its
    # private key never leaves KMS.
    private_key_encrypted: Mapped[bytes | None] = mapped_column(LargeBinary, default=None)
    kms_key_arn: Mapped[str | None] = mapped_column(String, default=None)
    status: Mapped[OidcKeyStatus] = mapped_column(
        Enum(OidcKeyStatus, name="oidc_key_status"), default=OidcKeyStatus.active
    )
    created_at: Mapped[datetime] = created_at_col()
    retiring_at: Mapped[datetime | None] = mapped_column(default=None)
    retired_at: Mapped[datetime | None] = mapped_column(default=None)


class CloudIntegration(Base):
    """Per-env cloud workload identity (SPECS §3.10). Plan vs apply assume different roles."""

    __tablename__ = "cloud_integrations"

    id: Mapped[uuid.UUID] = pk_uuid()
    environment_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("environments.id", ondelete="CASCADE"), unique=True
    )
    provider: Mapped[CloudProvider] = mapped_column(
        Enum(CloudProvider, name="cloud_provider"), default=CloudProvider.aws
    )
    # The default roles: both, or neither when the integration only defines profiles (§10.6).
    plan_role_arn: Mapped[str | None] = mapped_column(String, default=None)
    apply_role_arn: Mapped[str | None] = mapped_column(String, default=None)
    region: Mapped[str | None] = mapped_column(String, default=None)
    session_duration: Mapped[int] = mapped_column(Integer, default=3600)
    # Named AWS profiles (§10.6): {name: {plan_role_arn, apply_role_arn, region}}, validated by
    # app.oidc.profiles.CloudProfile — replaced whole, never queried per entry.
    profiles: Mapped[dict[str, dict[str, str | None]]] = mapped_column(
        JSONB, default=dict, server_default=text("'{}'::jsonb")
    )
    # The state backend identity (§10.6): the name of one of `profiles`, used by an unmanaged
    # backend's `init`. Not a FK — `profiles` is JSONB; app.oidc.profiles checks membership.
    state_profile: Mapped[str | None] = mapped_column(String, default=None)
    created_at: Mapped[datetime] = created_at_col()
    updated_at: Mapped[datetime] = updated_at_col()
