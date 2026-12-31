from __future__ import annotations

import os

# Several API processes in one container (WEB_CONCURRENCY) each count on their own: with this
# directory set (the API image does), prometheus_client keeps the values in files there, and any
# process answers a scrape for all of them. It reads the variable when a metric is created.
_MULTIPROC_DIR = os.environ.get("PROMETHEUS_MULTIPROC_DIR")
if _MULTIPROC_DIR:
    os.makedirs(_MULTIPROC_DIR, exist_ok=True)

from prometheus_client import (  # noqa: E402
    CONTENT_TYPE_LATEST,
    CollectorRegistry,
    Counter,
    Gauge,
    Histogram,
    generate_latest,
    multiprocess,
)

# Prometheus metrics (SPECS §H). Cardinality is bounded — labels are state/phase/result only, never
# a run id. Gauges are refreshed from the DB at scrape time (see render_metrics); counters and
# histograms are incremented at the relevant code points.

# `mostrecent`: every process reads the same database, so the last scrape's value is the value.
runs_total = Gauge(
    "stackd_runs_total",
    "Runs by state (snapshot at scrape)",
    ["state"],
    multiprocess_mode="mostrecent",
)
queue_depth = Gauge(
    "stackd_queue_depth",
    "Runs waiting to be claimed (queued + confirmed)",
    multiprocess_mode="mostrecent",
)
workers_online = Gauge(
    "stackd_workers_online",
    "Workers seen within the offline window",
    multiprocess_mode="mostrecent",
)

claim_latency = Histogram(
    "stackd_claim_latency_seconds",
    "Time a run waited claimable (since creation; an apply since confirmation) before a claim",
    buckets=(0.5, 1, 2, 5, 10, 30, 60, 300),
)
run_duration = Histogram(
    "stackd_run_duration_seconds",
    "Wall-clock from claim to terminal state, by job phase",
    ["phase"],
    buckets=(5, 15, 30, 60, 120, 300, 600, 1800, 3600),
)
webhook_total = Counter("stackd_webhook_total", "VCS webhooks received", ["result"])
scheduler_task_failures = Counter(
    "stackd_scheduler_task_failures_total",
    "Periodic task runs that raised or overran their time budget (§7.5)",
    ["task"],
)
# On-demand launches (§7.6). `pool` is the pool's name: admin-defined, so bounded.
worker_launches = Counter(
    "stackd_worker_launches_total",
    "On-demand worker launches by outcome (launched, registered, done, failed_<reason class>)",
    ["pool", "outcome"],
)
worker_launch_seconds = Histogram(
    "stackd_worker_launch_seconds",
    "From the motivating run becoming claimable to its launch's worker registering",
    buckets=(5, 15, 30, 60, 120, 300, 600, 1200),
)
outbox_dead_letters = Counter(
    "stackd_outbox_dead_letters_total",
    "Outbox rows abandoned after their last delivery attempt (§7.5)",
    ["outbox"],
)


def render() -> tuple[bytes, str]:
    """Serialize the current registry for the /metrics endpoint, over every process of the
    container when they share a directory."""
    if _MULTIPROC_DIR:
        registry = CollectorRegistry()
        multiprocess.MultiProcessCollector(registry)  # type: ignore[no-untyped-call]
        return generate_latest(registry), CONTENT_TYPE_LATEST
    return generate_latest(), CONTENT_TYPE_LATEST
