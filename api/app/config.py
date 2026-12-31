from __future__ import annotations

import base64
from functools import lru_cache
from typing import Literal

from pydantic import field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="", case_sensitive=False, extra="ignore")

    # Environment
    stackd_env: str = "development"
    stackd_log_format: str = "json"  # structured JSON logs by default; "pretty" for local reading
    stackd_log_level: str = "INFO"  # raise to DEBUG to also capture reads/polls/heartbeats

    # Database
    database_url: str = "postgresql+asyncpg://stackd:stackd@localhost:5432/stackd"
    # Connection pool of each API process (docs/guide/workers-and-scaling.md#database-connections).
    stackd_db_pool_size: int = 10
    stackd_db_max_overflow: int = 10
    stackd_db_pool_timeout_seconds: int = 30
    # Server-side timeouts set on the API's own connections — not on Alembic's, nor the audit
    # purge's. 0 leaves the server's (role/database) setting in place.
    stackd_db_idle_in_transaction_timeout_seconds: int = 300
    stackd_db_lock_timeout_seconds: int = 30
    stackd_db_statement_timeout_seconds: int = 0

    # Crypto / sessions
    stackd_encryption_key: str = ""  # base64-encoded 32 bytes (AES-256-GCM master key, §1)
    stackd_jwt_secret: str = ""

    access_token_ttl_seconds: int = 15 * 60
    refresh_token_ttl_seconds: int = 14 * 24 * 3600
    # Tabs share one refresh cookie: a reuse of a token rotated less than this long ago is a
    # concurrent refresh, not a theft, and gets an access token instead of revoking (SPECS §2.5).
    stackd_refresh_reuse_grace_seconds: int = 30
    # Worker JWTs expire so a leaked token can't claim jobs forever; the agent re-registers on 401
    # to refresh (and re-create its row if a pool reset wiped it).
    worker_token_ttl_seconds: int = 24 * 3600

    # Auth
    stackd_dev_auth: bool = False
    # Comma-separated Google `hd` allowlist (§2.1). Empty admits no Google login (fail closed) and
    # is refused at production startup; dev login does not read it.
    stackd_allowed_domains: str = ""
    # Comma-separated emails made `admin` when they first sign in (§2.1). Set, it replaces the
    # "first user is admin" bootstrap: no race for the admin seat on a fresh instance.
    stackd_bootstrap_admin_emails: str = ""
    google_client_id: str = ""
    google_client_secret: str = ""
    stackd_public_url: str = "http://localhost:8000"  # browser/OAuth + OIDC issuer (must be public)
    # Base URL workers use to reach the API (state backend). Defaults to the public URL; in compose
    # set it to the in-network address (http://api:8000) since workers can't resolve localhost.
    stackd_internal_url: str | None = None
    # Base URL of the SPA, used to build deep links in outbound notifications. Defaults to the
    # public URL; in dev the front is served separately (http://localhost:5173).
    stackd_app_url: str | None = None
    # GitHub API base for VCS post-back (§18); override for GitHub Enterprise.
    stackd_github_api_url: str = "https://api.github.com"
    # GitHub's web host: where an admin registers the App, the only host its tokens go to (§18.2).
    stackd_github_url: str = "https://github.com"

    # Workload OIDC issuer signing key (§3.11, §10): `local` (an RSA key AES-GCM encrypted in the
    # DB, signing in process) or `kms` (an AWS KMS RSA key: the private key never leaves KMS).
    stackd_oidc_signer: Literal["local", "kms"] = "local"
    stackd_oidc_kms_key_arn: str | None = None
    # Production requires `kms` unless this explicit acknowledgement is set.
    stackd_allow_local_signer: bool = False

    # Object storage
    s3_endpoint_url: str | None = None
    s3_bucket: str = "stackd"
    s3_access_key: str = ""
    s3_secret_key: str = ""
    aws_region: str = "garage"
    # Every AWS client (S3, KMS, STS); the read timeout bounds each socket read, not a transfer.
    stackd_aws_connect_timeout_seconds: float = 5
    stackd_aws_read_timeout_seconds: float = 30
    stackd_aws_max_attempts: int = 3
    # Largest state document the HTTP backend accepts (413 past it, §11.2).
    stackd_state_max_bytes: int = 64 * 1024 * 1024

    # Retention (§5.2, §6.1, §7.5): hot log rows are purged this long after the run's logs reach S3;
    # the audit trail is purged past `audit_retention_days` by a distinct DB role, only when its
    # connection URL is configured (never the application role).
    log_hot_retention_days: int = 7
    audit_retention_days: int = 730
    stackd_audit_purge_database_url: str | None = None

    # Dev timings
    stackd_heartbeat_interval: int = 20
    stackd_worker_offline_seconds: int = 60
    stackd_worker_lost_seconds: int = 120
    # Hard budget for an apply (§4.2): the worker kills tofu/terraform `apply` past this, and the
    # API only reclaims an applying run from a lost worker after the budget + grace. Keeping the
    # reclaim window above the budget means a healthy long apply is never failed mid-flight;
    # scoping the OIDC/state tokens to budget + grace means a reaped worker can no longer write.
    stackd_apply_timeout_seconds: int = 15 * 60
    stackd_apply_lost_grace_seconds: int = 5 * 60
    stackd_head_poll_interval: int = 900
    stackd_apply_affinity_seconds: int = 60
    # On-demand launches (§7.6): a `pending` launch fails past the wake-up timeout; a launch's
    # registration token lives for the register timeout, and a `launched` launch whose worker has
    # not registered by then fails.
    stackd_launch_wakeup_timeout_seconds: int = 300
    stackd_launch_register_timeout_seconds: int = 600
    # The `launch_workers` scheduler task (§7.5): its period, how often a `pending` launch's
    # wake-up is re-sent, and how long an offline one-shot worker's row is kept.
    stackd_launch_interval_seconds: int = 10
    stackd_launch_wakeup_retry_seconds: int = 30
    stackd_launch_worker_retention_seconds: int = 24 * 3600
    # A pool whose launches keep failing waits base * 2^(n-1) after its n-th consecutive failure,
    # capped at max, before its next launch (§7.6).
    stackd_launch_backoff_base_seconds: int = 60
    stackd_launch_backoff_max_seconds: int = 30 * 60
    # Server-side cap on a claim long-poll's `?wait=` (§7.2).
    stackd_claim_max_wait_seconds: int = 30
    # Drift detection (§19): minimum spacing between read-only drift plans per environment.
    stackd_drift_interval_seconds: int = 21600  # 6h

    # Environment rollouts (§21.6): how long an approval lets creates-only plans apply unattended.
    stackd_rollout_approval_ttl_seconds: int = 24 * 3600

    # Live WebSocket (§5.3): the auth message must arrive within this delay (else 4401), and one
    # socket holds at most this many distinct channels (else it is closed with 1008).
    stackd_ws_auth_timeout_seconds: int = 10
    stackd_ws_max_subscriptions: int = 1000
    # Outbound outboxes (notifications, VCS post-back — §7.5): a failed delivery is retried with
    # exponential backoff (the base doubling up to the cap, ±20 % jitter; later if the receiver's
    # Retry-After asks) until the attempts budget is spent. The defaults span ~1 h 20 min, past a
    # typical GitHub or Slack incident.
    stackd_outbox_max_attempts: int = 12
    stackd_outbox_backoff_base_seconds: int = 10
    stackd_outbox_backoff_max_seconds: int = 900

    # Background scheduler (§7.5) — disabled under tests so it can't fail runs mid-assertion.
    stackd_run_scheduler: bool = True

    # Observability / guardrails (§H).
    stackd_otlp_endpoint: str | None = None  # set → enable OpenTelemetry OTLP export (no-op unset)
    stackd_discovery_max_repo_mb: int = 200  # reject input-discovery clones larger than this
    stackd_discovery_max_tf_files: int = 500  # cap the .tf files parsed during discovery
    stackd_detection_max_tf_files: int = 10_000  # cap the .tf files stack detection reads (§18.3)

    @field_validator("stackd_dev_auth")
    @classmethod
    def _no_dev_auth_in_prod(cls, v: bool, info) -> bool:  # type: ignore[no-untyped-def]
        # Hard guard (DEV §3): dev login must never be reachable in production.
        if v and info.data.get("stackd_env") == "production":
            raise ValueError("STACKD_DEV_AUTH cannot be enabled when STACKD_ENV=production")
        return v

    @model_validator(mode="after")
    def _kms_signer_has_a_key(self) -> Settings:
        if self.stackd_oidc_signer == "kms" and not self.stackd_oidc_kms_key_arn:
            raise ValueError("STACKD_OIDC_SIGNER=kms needs STACKD_OIDC_KMS_KEY_ARN")
        return self

    @model_validator(mode="after")
    def _production_ready(self) -> Settings:
        """Refuse to start a production API on dev-grade settings (§13): a master key that does not
        decode to 32 bytes, a short session-signing secret, or a public URL that is not https (the
        OIDC issuer AWS fetches, the session cookies), or no Google `hd` allowlist (§2.1 — the
        login would admit nobody)."""
        if not self.is_production:
            return self
        problems: list[str] = []
        try:
            self.encryption_key_bytes  # noqa: B018 — validates the decoded length
        except ValueError:
            problems.append("STACKD_ENCRYPTION_KEY must be a base64-encoded 32-byte key")
        if len(self.stackd_jwt_secret) < 32:
            problems.append("STACKD_JWT_SECRET must be at least 32 characters")
        if not self.stackd_public_url.startswith("https://"):
            problems.append("STACKD_PUBLIC_URL must be an https:// URL")
        if not self.allowed_domains:
            problems.append("STACKD_ALLOWED_DOMAINS must list at least one Google Workspace domain")
        if self.stackd_oidc_signer == "local" and not self.stackd_allow_local_signer:
            problems.append(
                "STACKD_OIDC_SIGNER must be `kms` (or acknowledge a local signing key with "
                "STACKD_ALLOW_LOCAL_SIGNER=true)"
            )
        if problems:
            raise ValueError("STACKD_ENV=production: " + "; ".join(problems))
        return self

    @property
    def apply_reclaim_window_seconds(self) -> int:
        """Apply budget + grace (§4.2) — the ONE definition of the reclaim window. Used for the
        apply OIDC token TTL, the apply state-token TTL, and the worker-lost reclaim cutoff, so
        the three can never drift apart."""
        return self.stackd_apply_timeout_seconds + self.stackd_apply_lost_grace_seconds

    @property
    def is_production(self) -> bool:
        return self.stackd_env == "production"

    @property
    def internal_url(self) -> str:
        return self.stackd_internal_url or self.stackd_public_url

    @property
    def bootstrap_admin_emails(self) -> set[str]:
        return {
            e.strip().lower() for e in self.stackd_bootstrap_admin_emails.split(",") if e.strip()
        }

    @property
    def allowed_domains(self) -> set[str]:
        return {d.strip() for d in self.stackd_allowed_domains.split(",") if d.strip()}

    @property
    def encryption_key_bytes(self) -> bytes:
        key = base64.b64decode(self.stackd_encryption_key)
        if len(key) != 32:
            raise ValueError("STACKD_ENCRYPTION_KEY must decode to 32 bytes (AES-256)")
        return key


@lru_cache
def get_settings() -> Settings:
    return Settings()
