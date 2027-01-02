from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime

from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError, IntegrityError, InterfaceError, OperationalError
from sqlalchemy.exc import TimeoutError as PoolTimeoutError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.crypto import decrypt
from app.drift.out_of_band import observes_state
from app.enums import (
    ACTIVE_STATES,
    AuditActorKind,
    JobPhase,
    RepoAuthKind,
    RunEventActor,
    RunState,
    RunType,
    VariableKind,
)
from app.errors import ProblemException
from app.logging import get_logger
from app.models.environment import Environment
from app.models.rollout import EnvRollout
from app.models.run import Run
from app.models.stack import Stack
from app.models.tier import Tier
from app.models.worker import Worker, WorkerPool
from app.oidc.identity import CloudIdentity, effective_identity
from app.oidc.precedence import split_shadowed
from app.oidc.profiles import for_phase as profiles_for_phase
from app.runs.artifacts import SAVED_PLAN_TYPES
from app.runs.commands import is_mutating
from app.runs.transition import transition
from app.stacks.access import load_credential
from app.stacks.credentials import credential_mask_values
from app.statebackend.tokens import StateScope, mint_state_token
from app.variables.resolution import ResolvedVariable, provenance_snapshot, resolve_variables
from app.workers.hooks import platform_hooks
from app.workers.tools import SQL_WORKER_CAN_RUN

# Derived from ACTIVE_STATES so the claim guard can never drift from the one_active_run_per_env
# index / the enum (a past bug: `running` was added to both but not here).
_ACTIVE_SQL = ", ".join(f"'{s.value}'" for s in ACTIVE_STATES)
_log = get_logger("stackd.worker")

# SQLSTATEs on which a claim gives way: lock_not_available, deadlock_detected,
# serialization_failure.
_RETRYABLE = frozenset({"55P03", "40P01", "40001"})

# Claim backoff (§7.2): a run whose job could not be built for a transient reason waits 10 s, then
# twice as long after each further failure, at most 5 min — the runs queued behind it keep moving.
_BACKOFF_BASE_SECONDS = 10
_BACKOFF_MAX_SECONDS = 300

# The claim's eligibility filters (SPECS §7.2) over a run `r`, its environment `e` and stack `s`,
# for a worker of a pool of the space `:space`, of effective labels `:labels`, tools `:tools` and id
# `:wid`. Shared with the on-demand launch demand (§7.6, `app/workers/launch_scheduler.py`), which
# evaluates them for a pool's future worker (`:wid` NULL), so the two can never disagree on what a
# worker could take.
CLAIMABLE_WHERE = f"""
      r.state IN ('queued', 'confirmed')
      AND (r.claimable_after IS NULL OR r.claimable_after <= now())
      AND e.locked = false
      -- A pool serves its own space only (§3.7, §13).
      AND s.space_id = :space
      -- NULLIF guards against JSONB 'null' (SQLAlchemy writes Python None as JSON null by default).
      AND COALESCE(NULLIF(e.labels, 'null'::jsonb), '{{}}'::jsonb) <@ CAST(:labels AS jsonb)
      -- Only a run whose stack's tool version this worker can run (§7.4).
      {SQL_WORKER_CAN_RUN}      AND (
        r.state = 'queued'
        OR r.worker_id = :wid
        OR r.confirmed_at < now() - make_interval(secs => :affinity)
        -- The plan's worker is offline (deregistered, or silent past the offline threshold) or
        -- gone: nobody to hold the apply for.
        OR NOT EXISTS (
          SELECT 1 FROM workers w WHERE w.id = r.worker_id AND w.status <> 'offline'
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM runs o
        WHERE o.environment_id = r.environment_id AND o.id <> r.id
          AND o.state IN ({_ACTIVE_SQL})
      )
"""

# Background work goes last: a bulk plan (§24) may queue hundreds of runs at once.
CLAIM_ORDER = "r.is_drift, (r.bulk_plan_id IS NOT NULL), r.created_at"

# Candidate selection (SPECS §7.2). FOR NO KEY UPDATE OF e SKIP LOCKED serializes claims per
# environment — NO KEY so that inserting a row referencing the env (a new run: its FK check takes
# FOR KEY SHARE) does not wait for the claim's commit; the one_active_run_per_env unique index
# (caught as 23505 below) is the real correctness guard.
_SELECT_CANDIDATE = text(
    f"""
    SELECT r.id AS run_id, r.state AS run_state
    FROM runs r
    JOIN environments e ON e.id = r.environment_id
    JOIN stacks s ON s.id = e.stack_id
    WHERE {CLAIMABLE_WHERE}
    -- Affinity first, then what someone waits for, then bulk plans (§24), then drift plans (§19);
    -- FIFO within each.
    ORDER BY (r.state = 'confirmed' AND r.worker_id = :wid) DESC, {CLAIM_ORDER}
    FOR NO KEY UPDATE OF e SKIP LOCKED
    LIMIT 1
    """
)


async def claim_one(session: AsyncSession, worker: Worker, affinity_seconds: int) -> Run | None:
    """Atomically claim the next eligible run for this worker, or return None."""
    space_id = await session.scalar(
        select(WorkerPool.space_id).where(WorkerPool.id == worker.pool_id)
    )
    row = (
        await session.execute(
            _SELECT_CANDIDATE.bindparams(
                space=space_id,
                wid=worker.id,
                labels=json.dumps(worker.labels or {}),
                tools=json.dumps(worker.tools) if worker.tools is not None else None,
                affinity=affinity_seconds,
            )
        )
    ).first()
    if row is None:
        return None

    run = await session.get(Run, row.run_id)
    assert run is not None
    target = RunState.preparing if run.state == RunState.queued else RunState.applying
    try:
        if run.rollout_id is not None:
            # The rollout's lock comes before the run's (§21.3), and a claim, holding its env's
            # row, never waits for it: a rollout busy right now is claimed at a later poll.
            await session.execute(
                select(EnvRollout.id)
                .where(EnvRollout.id == run.rollout_id)
                .with_for_update(nowait=True)
            )
        await transition(
            session,
            run,
            target,
            actor=RunEventActor.worker,
            actor_id=worker.id,
            fields={
                "worker_id": worker.id,
                "claimed_at": datetime.now(UTC),
                "claimable_after": None,
                "claim_attempts": 0,
            },
        )
    except (ProblemException, IntegrityError):
        # Lost the race (another worker won, or one_active_run_per_env 23505) → nothing to claim.
        await session.rollback()
        return None
    except DBAPIError as exc:
        # A lock not available now (55P03), a deadlock (40P01) or a serialization failure: the
        # claim gives way, the worker polls again — never a 500.
        if getattr(exc.orig, "sqlstate", None) not in _RETRYABLE:
            raise
        await session.rollback()
        return None
    # Claim latency (§20.1): how long the run waited claimable before a worker picked it up —
    # from its confirmation for an apply claim (not the plan and the human wait before it), from
    # its creation for a plan or command claim.
    from app.observability import metrics

    claimable_at = run.confirmed_at if target == RunState.applying else None
    waited = datetime.now(UTC) - (claimable_at or run.created_at)
    metrics.claim_latency.observe(waited.total_seconds())
    return run


def is_transient_db_error(exc: BaseException) -> bool:
    """A database failure a later attempt can get past: no pooled connection free, a connection
    lost, a lock or statement timeout, a deadlock or serialization failure, the server shutting
    down or out of resources. Anything else (a constraint, bad data, a bug) is not."""
    if isinstance(exc, PoolTimeoutError):
        return True
    if not isinstance(exc, DBAPIError):
        return False
    if exc.connection_invalidated or isinstance(exc, (OperationalError, InterfaceError)):
        return True
    sqlstate = getattr(exc.orig, "sqlstate", None) or ""
    return sqlstate in _RETRYABLE or sqlstate[:2] in ("08", "53", "57")


async def defer_claim(session: AsyncSession, run_id: uuid.UUID) -> None:
    """Put a run whose job could not be built for a transient reason (§7.2) out of the claim's
    reach for its backoff, in a transaction of its own (the caller has rolled the claim back). Not
    a state change: the run stays queued/confirmed."""
    await session.execute(
        text(
            f"""
            UPDATE runs SET
              claimable_after = now() + make_interval(secs => least(
                {_BACKOFF_MAX_SECONDS},
                {_BACKOFF_BASE_SECONDS} * power(2, least(claim_attempts, 16))
              )),
              claim_attempts = claim_attempts + 1
            WHERE id = :id AND state IN ('queued', 'confirmed')
            """
        ).bindparams(id=run_id)
    )
    await session.commit()


def holds_apply_credentials(run: Run) -> bool:
    """True when the run's claimed job holds apply (write) credentials: an apply, or a mutating
    command run (§4.3). The ONE definition of a "mutating job", shared by the job's credential
    phase (apply OIDC role + cap, apply-window state token) and the worker-lost reclaim cutoff
    (scheduler), so a job's write credentials expire by the time another run can take its env."""
    if run.type == RunType.command:
        return is_mutating((run.command or {}).get("name", ""))
    return run.state == RunState.applying


def _state_scope(run: Run, cred_phase: JobPhase) -> StateScope:
    """The job's state-token scope, bound at mint time (§11.2): only a job holding apply credentials
    writes state. A plan job reads and locks — `tofu plan` (`-refresh-only` included) takes the lock
    but never persists state. A proposed run (drift included) and a read-only command only read:
    they are handed no lock address, and `output`/`show`/`state list|show`/`providers`/`validate`
    never lock anyway."""
    if run.type == RunType.proposed:
        return "ro"
    if cred_phase == JobPhase.apply:
        return "rw"
    return "ro" if run.type == RunType.command else "plan"


def withholds_secrets(run: Run) -> bool:
    """True when the run's job gets none of the environment's secrets (§13): a pull request's plan.
    Nobody has reviewed its code, and repo code runs inside tofu (`data "external"`, provisioners)
    with everything tofu gets. No per-environment opt-in: always withheld (§13, decided)."""
    return run.plans_unreviewed_code


def _is_secret(rv: ResolvedVariable) -> bool:
    """A sensitive variable, of either kind, or an external secret reference (§15.1: always
    sensitive, whatever its flag says)."""
    return rv.sensitive or rv.is_reference


def _is_hcl_tfvar(rv: ResolvedVariable) -> bool:
    """True when a terraform var must be written verbatim to the HCL tfvars file (§3.4, Phase D): an
    `hcl`-typed var with a value. It is then excluded from the JSON tfvars to avoid a double
    definition. Everything else (plain strings, dependency outputs) stays JSON-typed."""
    return rv.kind == VariableKind.terraform and rv.hcl and rv.value is not None


async def build_job_payload(session: AsyncSession, run: Run) -> dict:
    """Construct the claim payload (SPECS §7.2). Resolves variables with secrets revealed; the
    agent masks them in logs. Snapshots provenance onto the run. A pull request's run gets no secret
    (§13, `withholds_secrets`)."""
    env = await session.get(Environment, run.environment_id)
    assert env is not None
    stack = await session.get(Stack, env.stack_id)
    assert stack is not None

    withhold = withholds_secrets(run)
    resolved = await resolve_variables(session, env, reveal_sensitive=not withhold)

    # §10.5: with a default role, the workload credentials are the job's only cloud
    # credentials. A static AWS credential resolved for the env is dropped before anything below
    # sees it — not fetched (an external reference), not in the env, the tfvars or `mask_values` —
    # and recorded in the provenance as `shadowed:<layer>`.
    identity = await effective_identity(session, env)
    shadowed: list[ResolvedVariable] = []
    if identity is not None:
        resolved, shadowed = split_shadowed(resolved, default_role=identity.has_default_role)

    withheld: list[ResolvedVariable] = []
    if withhold:
        # Dropped before anything below sees them: no sensitive variable reaches `sensitive_env`,
        # the tfvars or `mask_values`, and no external reference is fetched. One the plan needs gets
        # no value: tofu falls back to the variable's default in the repo, or fails with "No value
        # for required variable" — never a stand-in value. The provenance keeps their names, as
        # `withheld:<layer>`: what this plan shows may come from a missing secret.
        withheld = [rv for rv in resolved if _is_secret(rv)]
        resolved = [rv for rv in resolved if not _is_secret(rv)]

    # Resolve external secret references (§15): fetch live values, or apply the configured fallback.
    # Raises SecretUnavailable (caught by the claim endpoint → run failed) when a reference can't
    # resolve and no fallback applies. Break-glass override values were sealed onto the run at
    # trigger time (§15.4). A failure anywhere below leaves nothing half written: the claim endpoint
    # runs this function in a savepoint and discards what it staged (run fields, audit events)
    # before failing the run.
    from app.secret_sources.service import resolve_references

    overrides: dict[str, str] = {}
    if run.secret_overrides_encrypted is not None:
        overrides = json.loads(decrypt(run.secret_overrides_encrypted))
    secret_provenance = await resolve_references(session, run, resolved, overrides=overrides)

    # §15.5: the confirm-time fallback gate was checked against the plan-time resolution. If a
    # reference newly resolves via fallback at the apply claim (e.g. the provider was up at plan and
    # is down now), re-enforce the gate here so a non-real secret can't slip into an apply.
    if run.state == RunState.applying and run.used_secret_fallback and not env.allow_fallback_apply:
        from app.secret_sources.providers import SecretUnavailable

        raise SecretUnavailable("secret_unavailable:fallback_apply_disabled")

    tfvars_json: dict[str, object] = {}
    hcl_tfvars: dict[str, str] = {}  # §3.4: written verbatim to a generated HCL .auto.tfvars
    env_vars: dict[str, str | None] = {}
    sensitive_env: dict[str, str | None] = {}
    for rv in resolved:
        if _is_hcl_tfvar(rv):
            assert rv.value is not None
            hcl_tfvars[rv.name] = rv.value
        elif rv.kind == VariableKind.terraform:
            tfvars_json[rv.name] = rv.value
        elif _is_secret(rv):
            sensitive_env[rv.name] = rv.value
        else:
            env_vars[rv.name] = rv.value

    # Inject upstream dependency outputs / mocks (§9.3): real value > mock > error.
    from app.audit import record_audit
    from app.dependencies.service import DependencyError, resolve_dependency_inputs

    dep = await resolve_dependency_inputs(session, env)
    for name, value in {**dep.resolved_inputs, **dep.mock_inputs}.items():
        tfvars_json[name] = value
    run.used_mocks = dep.used_mocks
    run.resolved_inputs = dep.resolved_inputs

    # §9.3: re-enforce the mock-apply gate at the apply claim, mirroring the secret-fallback gate
    # above. The confirm-time gate checked the plan-time resolution; if a dependency input newly
    # falls back to a mock between confirm and apply (the upstream output expired or its env was
    # destroyed), a non-real value must not slip into an apply.
    if run.state == RunState.applying and dep.used_mocks and not env.allow_mock_apply:
        raise DependencyError("dependency_mock:mock_apply_disabled")
    if dep.consumed_mocks:
        await record_audit(
            session,
            action="dependency.mock_consumed",
            actor_kind=AuditActorKind.worker,
            target_kind="run",
            target_id=run.id,
            context={"refs": dep.consumed_mocks},
        )

    # Provenance snapshot (§3.4): layered resolution, then dependency/mock overrides.
    provenance = {rv.injected_name: f"withheld:{rv.provenance}" for rv in withheld}
    provenance.update(provenance_snapshot(resolved))
    provenance.update(dep.provenance)
    provenance.update(secret_provenance)  # §15: secret:/secret_fallback:/secret_override:
    provenance.update({rv.injected_name: f"shadowed:{rv.provenance}" for rv in shadowed})
    run.variable_provenance = provenance

    # The repo credential stays with a proposed run: it clones the pull request's commit and lets
    # `init` fetch the modules hosted next to it; no hook ever gets it (§8.3).
    # With a GitHub App (§18.2) the job gets a `token` like any other: new, read-only, limited to
    # the stack's repositories, dead within the hour.
    repo_auth, repo_secret = await (await load_credential(session, stack)).git(for_job=True)
    repo_credentials: dict[str, str | None] = {"kind": repo_auth.value}
    if repo_secret is not None:
        field = "ssh_private_key" if repo_auth == RepoAuthKind.deploy_key else "token"
        repo_credentials[field] = repo_secret

    # An apply or a mutating subcommand gets the apply role; a plan or a read-only subcommand the
    # (read-only) plan role. A plan/apply job's type is its credential phase.
    cred_phase = JobPhase.apply if holds_apply_credentials(run) else JobPhase.plan
    phase = JobPhase.command if run.type == RunType.command else cred_phase

    # Managed state (§11): hand the worker an HTTP backend with a job-scoped state token.
    settings = get_settings()
    backend = None
    if env.managed_state:
        scope = _state_scope(run, cred_phase)
        base = settings.internal_url.rstrip("/")  # worker-reachable, not the public URL
        # A job holding apply credentials (an apply, or a mutating command) gets a state token that
        # lives only for the apply budget + grace — the same window as its OIDC cap and its
        # worker-lost reclaim cutoff (§4.2) — so a reaped/partitioned worker loses state-write
        # access before another run can take the env. Plan/read-only jobs keep the generous window.
        state_ttl = (
            settings.apply_reclaim_window_seconds if cred_phase == JobPhase.apply else 6 * 3600
        )
        token = mint_state_token(
            environment_id=env.id, run_id=run.id, scope=scope, ttl_seconds=state_ttl
        )
        addr = f"{base}/state/v1/{env.id}"
        backend = {"type": "http", "address": addr, "username": "env", "password": token}
        if scope != "ro":
            # A `ro` job gets no lock address: tofu's http backend then skips locking altogether
            # instead of sending a LOCK its token is refused (which failed every proposed plan).
            backend.update(
                lock_address=f"{addr}/lock",
                unlock_address=f"{addr}/lock",
                lock_method="LOCK",
                unlock_method="UNLOCK",
            )

    # §10: a proposed run keeps its OIDC credentials — those of the plan role, read-only by design
    # (§10.3: "a PR plan physically cannot modify the infra"), which a plan needs to refresh.
    cloud_credentials = await _cloud_credentials(session, identity, env, stack, run, cred_phase)

    # Literal secret values the agent masks in ALL log output (§5.1) — sensitive variables, the
    # short-lived state-backend and OIDC tokens, and the repo credential (a token rides inside
    # URLs, so a failed `git clone` or module download could otherwise echo it to logs).
    mask_values = [rv.value for rv in resolved if _is_secret(rv) and rv.value]
    if backend:
        mask_values.append(backend["password"])
    if cloud_credentials and cloud_credentials.get("oidc_token"):
        mask_values.append(cloud_credentials["oidc_token"])
    if repo_secret:
        mask_values.extend(credential_mask_values(repo_auth, repo_secret))

    return {
        "job_id": str(run.id),
        "phase": phase.value,
        # The job's credential phase (§4.3/§7.2): "apply" when it holds apply credentials (an apply,
        # a mutating command), else "plan". Sent explicitly so the worker never re-derives it.
        "cred_phase": cred_phase.value,
        # Hard apply budget (§4.2): the worker kills `apply` — and a cred_phase=apply command — past
        # this. API-owned so the cap and the worker-lost reclaim window can never drift apart.
        "apply_timeout_seconds": settings.stackd_apply_timeout_seconds,
        "refresh_only": run.is_drift,  # §19: drift plan uses `-refresh-only` (state vs reality)
        # §7.4: a destroy run plans with `-destroy`; its saved plan carries that to the apply.
        "destroy": run.type == RunType.destroy,
        # §7.4: the plan job uploads its plan file (when it has changes) for every run that can
        # later be applied; the apply job downloads and applies exactly it.
        "save_plan": phase == JobPhase.plan and run.type in SAVED_PLAN_TYPES,
        # §3.5/§7.4: a targeted / replace plan's `-target=`/`-replace=` addresses — the plan job
        # only. The apply job applies the saved plan, which already carries them: it never re-plans.
        "plan_options": (
            run.plan_options
            if phase == JobPhase.plan and run.type in (RunType.tracked, RunType.destroy)
            else None
        ),
        "command": run.command,  # set only for RunType.command jobs
        # §7.4: what such a run's `init` resolves is not kept for the worker's other jobs.
        "unreviewed_code": run.plans_unreviewed_code,
        "environment": {
            "id": str(env.id),
            "name": env.name,
            "stack_name": stack.name,
            "repo_url": stack.repo_url,
            "commit_sha": run.commit_sha,
            "branch": env.branch,
            "project_root": stack.project_root,
            "tool": stack.tool.value,
            "tool_version": stack.tool_version,
        },
        "repo_credentials": repo_credentials,
        "env": env_vars,
        "sensitive_env": sensitive_env,
        "tfvars_json": tfvars_json,
        "hcl_tfvars": hcl_tfvars,  # §3.4 — verbatim HCL values, written to a separate .auto.tfvars
        "mask_values": mask_values,
        "hooks": await platform_hooks(session, stack_id=stack.id, env_id=env.id),
        # §8.3: may the repo's own hooks run at before_apply/after_apply on this env's tier? Off
        # unless the tier says so (a missing tier row: off).
        "repo_hooks_at_apply": await _repo_hooks_at_apply(session, env),
        "backend": backend,  # §11 — the managed HTTP backend (None when unmanaged)
        # Unmanaged state only: a repo-relative `-backend-config=<file>` and/or inline key=value
        # `-backend-config` settings passed at init.
        "backend_config_file": None if env.managed_state else env.backend_config_file,
        "backend_config": None if env.managed_state else env.backend_config,
        # §19.7: read the state's serial/lineage and report them (state_observed) — unmanaged
        # state, reviewed code only.
        "observe_state": observes_state(run, env),
        # §3.4: the repo's tfvars files, managed state or not — the agent passes them as
        # `-var-file=` to the commands that read variables, Stackd's own files after them.
        "var_files": list(env.var_files or []),
        "cloud_credentials": cloud_credentials,
        "resolved_inputs": {f"TF_VAR_{k}": v for k, v in dep.resolved_inputs.items()},
        "mock_inputs": {f"TF_VAR_{k}": v for k, v in dep.mock_inputs.items()},
    }


async def _repo_hooks_at_apply(session: AsyncSession, env: Environment) -> bool:
    allowed = (
        await session.execute(select(Tier.repo_hooks_at_apply).where(Tier.name == env.tier))
    ).scalar_one_or_none()
    return bool(allowed)


async def _cloud_credentials(  # type: ignore[no-untyped-def]
    session, identity: CloudIdentity | None, env, stack, run, phase
) -> dict | None:
    """OIDC workload credentials for the phase (§10): plan vs apply assume different roles.

    A token that cannot be signed raises WorkloadSigningUnavailable when a retry can get past it
    (the claim endpoint rolls the claim back, the run keeps its state) and WorkloadSigningError
    otherwise (the run fails closed) — §3.11. Either carries a generic code only; the provider's
    message (role and key ARNs, account id) is logged server-side, never stored on the run."""
    from app.oidc.issuer import (
        WorkloadSigningError,
        WorkloadSigningUnavailable,
        classify_signing_failure,
        sign_workload_token,
    )

    if identity is None:
        return None
    try:
        token = await sign_workload_token(
            session, env, stack, run, phase, ttl=identity.session_duration
        )
    except Exception as exc:  # classified below: KMS, the network, the DB pool, a bad key…
        transient, code = classify_signing_failure(exc)
        _log.warning(
            "workload token not signed",
            extra={
                "event": "oidc.signing_failed",
                "run_id": str(run.id),
                "code": code,
                "transient": transient,
                "error_type": type(exc).__name__,
                "error": str(exc)[:1000],
            },
        )
        if transient:
            raise WorkloadSigningUnavailable(code) from exc
        raise WorkloadSigningError(code) from exc
    return {
        "provider": identity.provider.value,
        "oidc_token": token,
        # Whether the token's expiry is part of the job's deadline (§7.4). Not for a plan that may
        # never use it: 30 min would cut the plans of every environment of the space. An apply's
        # covers its whole window, and its last state write may need it.
        "bounds_job": phase == JobPhase.apply or not identity.inherited_only,
        # null: named profiles only — the worker sets no default identity (§10.6).
        "role_arn": identity.default_role(phase),
        "region": identity.region,
        "profiles": profiles_for_phase(identity.profiles, phase),
        # §10.6: the backend's identity — only for a backend the repo configures; managed state
        # goes through Stackd's HTTP backend with a state token, no AWS identity.
        "state_profile": None if env.managed_state else identity.state_profile,
    }
