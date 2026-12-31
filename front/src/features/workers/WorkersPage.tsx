import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { observability, workers } from "@/api/resources";
import type { HealthWorker, LogEntry } from "@/api/types";
import { useIsAdmin } from "@/auth/session";
import { relative } from "@/lib/time";
import { Button } from "@/ui/Button";
import { Dialog, DialogContent } from "@/ui/overlays";
import {
  Badge,
  EmptyState,
  Field,
  HelpLink,
  Input,
  NativeSelect,
  PageHeader,
  Pill,
  Section,
  Skeleton,
  Table,
  Td,
  Th,
} from "@/ui/primitives";
import { cn } from "@/ui/cn";
import { QueryError } from "@/ui/ProblemBanner";
import { shortId } from "@/lib/ids";
import { PoolsPanel } from "./PoolsPanel";

// Workers & platform health (DESIGN §5.9). Telemetry is neutral: only a failing check or an error is
// red; "ok" is not green (green means a run succeeded, §3.6).

const LONG_POLL = "/worker/v1/jobs/claim";

/** One health figure of the unboxed stat row: a quiet label over the value. Only a failing check is
 *  coloured, and it carries a ✕ too (colour never alone). */
function Metric({
  label,
  value,
  failing,
  help,
}: {
  label: string;
  value: string | number;
  failing?: boolean;
  /** What the figure counts, under it. */
  help?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="eyebrow">{label}</span>
      <span
        className={cn(
          "text-[20px] leading-7 font-semibold tabular-nums",
          failing ? "text-st-failed" : "text-primary",
        )}
      >
        {failing && <span aria-hidden>✕ </span>}
        {value}
      </span>
      {help && <span className="max-w-[32ch] text-[13px] text-muted">{help}</span>}
    </div>
  );
}

/**
 * A worker tool probe as the agent reports it: the first line of `tofu version` ("OpenTofu
 * v1.12.2"), or — when the probe itself failed, which the agent reports as a raw Python error
 * ("<error: [Errno 2] No such file or directory: 'terraform'>") — what that means.
 */
export function toolVersion(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "—";
  const err = /^<error:\s*(.*)>$/s.exec(raw.trim());
  if (err) {
    if (/no such file or directory|not found|errno 2/i.test(err[1])) return "not installed";
    if (/timed out|timeout/i.test(err[1])) return "did not answer in time";
    return `could not run (${readableError(err[1])})`;
  }
  return raw.trim().split("\n")[0];
}

/** A raw Python exception text, shortened to what a person can act on. */
export function readableError(raw: unknown): string {
  const text = typeof raw === "string" ? raw : raw == null ? "" : JSON.stringify(raw);
  const lastLine = text.trim().split("\n").filter(Boolean).pop() ?? "";
  return (
    lastLine
      // "PermissionError: …" → "…" (the exception class says nothing to a reader)
      .replace(/^[A-Za-z_.]*(Error|Exception):\s*/, "")
      // "[Errno 13] Permission denied: '/x'" → "Permission denied: '/x'"
      .replace(/^\[Errno \d+\]\s*/, "")
      .slice(0, 200) || "no detail"
  );
}

function groupByPool(items: HealthWorker[]): [string | null, HealthWorker[]][] {
  const map = new Map<string | null, HealthWorker[]>();
  for (const w of items) map.set(w.pool, [...(map.get(w.pool) ?? []), w]);
  return [...map.entries()];
}

function Labels({ labels }: { labels: Record<string, unknown> | null }) {
  const entries = Object.entries(labels ?? {});
  if (!entries.length) return <span className="text-muted">—</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {entries.map(([k, v]) => (
        <Pill key={k} className="font-data text-[12px]">
          {k}={String(v)}
        </Pill>
      ))}
    </span>
  );
}

/** A worker started on demand for one job (SPECS §7.6). For an admin it opens its pool's launches. */
export function OneShotBadge({
  worker,
  onLaunches,
}: {
  worker: Pick<HealthWorker, "launch_id" | "pool_id">;
  onLaunches?: (poolId: string) => void;
}) {
  const title = `Started on demand for a single job (launch ${shortId(worker.launch_id!)}): it exits after it.`;
  const badge = (
    <Badge glyph="↯" title={onLaunches ? undefined : title} className={onLaunches ? undefined : "ml-2"}>
      one-shot
    </Badge>
  );
  return onLaunches ? (
    <button
      type="button"
      title={`${title} Show the pool's launches.`}
      className="ml-2 inline-flex min-h-6 items-center align-middle"
      onClick={() => onLaunches(worker.pool_id)}
    >
      {badge}
      <span className="sr-only">: show the pool&apos;s launches</span>
    </button>
  ) : (
    badge
  );
}

export function WorkersPage() {
  const isAdmin = useIsAdmin();
  const [params, setParams] = useSearchParams();
  const [diag, setDiag] = useState<HealthWorker | null>(null);
  const health = useQuery({ queryKey: ["health"], queryFn: observability.health, refetchInterval: 5000 });
  const h = health.data;
  const setParam = (key: string, value: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        title="Workers & health"
        meta="The agents that execute runs, and how the platform is doing."
      />
      {health.isError && (
        <QueryError
          error={health.error}
          title={
            h
              ? "The API health endpoint does not answer: the figures below may be out of date."
              : "The API health endpoint does not answer."
          }
          onRetry={() => health.refetch()}
        />
      )}
      {!h ? (
        health.isError ? null : (
          <div aria-busy="true">
            <span role="status" className="sr-only">
              Loading…
            </span>
            <Skeleton className="h-20 w-full" />
          </div>
        )
      ) : (
        <>
          <div className="flex flex-wrap gap-x-10 gap-y-4 border-b border-line pb-6" aria-live="polite">
            <Metric label="API" value={h.status} failing={h.status !== "ok"} />
            <Metric label="Database" value={h.checks.database} failing={h.checks.database !== "ok"} />
            <Metric
              label="Workers online"
              value={`${h.workers.online}/${h.workers.total}`}
              failing={h.workers.total > 0 && h.workers.online === 0}
            />
            <Metric label="Runs active / queued" value={`${h.runs.active} / ${h.runs.queued}`} />
            <Metric
              label="Warnings & errors"
              value={h.log_buffer.recent_warn_error}
              help={
                <>
                  WARNING and ERROR lines among the API&apos;s last {h.log_buffer.size} log lines — not failed
                  runs.{" "}
                  {isAdmin && (
                    <a
                      href="#platform-logs"
                      className="link"
                      onClick={(e) => {
                        e.preventDefault();
                        setParam("logs_level", "WARNING");
                        document.getElementById("platform-logs")?.scrollIntoView({ block: "start" });
                      }}
                    >
                      Show them
                    </a>
                  )}
                </>
              }
            />
          </div>

          <Section
            title="Workers"
            description="Grouped by pool. A run goes to a worker whose labels cover the environment's labels."
          >
            {h.workers.items.length === 0 ? (
              <EmptyState title="No worker registered.">
                Create a pool below and start an agent with its token.{" "}
                <HelpLink topic="runWorker">Running a worker</HelpLink>
              </EmptyState>
            ) : (
              groupByPool(h.workers.items).map(([pool, items]) => (
                <div key={pool ?? "(no pool)"} className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold">{pool ?? "(no pool)"}</span>
                    <span className="text-[13px] text-muted tabular-nums">
                      {items.filter((w) => w.online).length}/{items.length} online
                    </span>
                    <Labels labels={items[0]?.pool_labels ?? null} />
                  </div>
                  <div className="overflow-x-auto">
                    <Table>
                      <thead>
                        <tr>
                          <Th>Name</Th>
                          <Th>Status</Th>
                          <Th>Last heartbeat</Th>
                          <Th>Labels</Th>
                          <Th>Runner</Th>
                          <Th>Agent</Th>
                          {isAdmin && <Th>Debug</Th>}
                        </tr>
                      </thead>
                      <tbody>
                        {items.map((w) => (
                          <tr key={w.id}>
                            <Td className="whitespace-nowrap font-medium">
                              {w.name}
                              {w.launch_id && (
                                <OneShotBadge
                                  worker={w}
                                  onLaunches={isAdmin ? (poolId) => setParam("launches", poolId) : undefined}
                                />
                              )}
                            </Td>
                            <Td
                              className={cn(
                                "whitespace-nowrap",
                                w.online ? "text-primary" : "text-st-failed",
                              )}
                            >
                              <span aria-hidden>{w.online ? "● " : "✕ "}</span>
                              {w.online ? "online" : "offline"}
                            </Td>
                            <Td className="text-muted tabular-nums">
                              {w.last_heartbeat_at ? relative(w.last_heartbeat_at) : "never"}
                            </Td>
                            <Td>
                              <Labels labels={w.labels} />
                            </Td>
                            <Td
                              className="text-muted"
                              title={
                                w.runner === "local"
                                  ? "Commands run as the agent's own user: trusted dev only"
                                  : w.runner === "isolated"
                                    ? "Each command runs as a fresh unprivileged uid (no Docker daemon)"
                                    : undefined
                              }
                            >
                              {w.runner ?? "—"}
                            </Td>
                            <Td className="font-data text-[13px] text-muted">{w.version ?? "—"}</Td>
                            {isAdmin && (
                              <Td>
                                <span className="flex gap-1">
                                  <Button
                                    size="sm"
                                    disabled={!w.online}
                                    onClick={() => setDiag(w)}
                                    title={w.online ? undefined : "Offline: it cannot run diagnostics"}
                                  >
                                    Diagnostics
                                  </Button>
                                  <Button size="sm" variant="ghost" onClick={() => setParam("worker", w.id)}>
                                    Logs
                                  </Button>
                                </span>
                              </Td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </Table>
                  </div>
                </div>
              ))
            )}
          </Section>
        </>
      )}

      {isAdmin && (
        <PoolsPanel
          expanded={params.get("launches")}
          onExpand={(poolId) => setParam("launches", poolId)}
          workerName={(id) => h?.workers.items.find((w) => w.id === id)?.name}
          onWorkerLogs={(id) => setParam("worker", id)}
          production={h?.env === "production"}
        />
      )}
      {isAdmin && (
        <PlatformLogs
          workerId={params.get("worker") ?? ""}
          onWorker={(v) => setParam("worker", v || null)}
          level={params.get("logs_level") ?? ""}
          onLevel={(v) => setParam("logs_level", v || null)}
        />
      )}

      <Dialog open={!!diag} onOpenChange={(v) => !v && setDiag(null)}>
        {diag && (
          <DialogContent
            wide
            title={`Diagnostics · ${diag.name}`}
            description="Runs a self-check bundle on the worker at its next heartbeat. Environment variable names only — never values."
          >
            <Diagnostics workerId={diag.id} />
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

function Diagnostics({ workerId }: { workerId: string }) {
  const request = useMutation({ mutationFn: () => workers.requestDiagnostics(workerId) });
  const { data } = useQuery({
    queryKey: ["diagnostics", workerId],
    queryFn: () => workers.diagnostics(workerId),
    refetchInterval: (q) =>
      q.state.data?.status === "done" || q.state.data?.status === "failed" ? false : 1500,
  });
  useEffect(() => {
    // One request per opening (the dialog remounts this component).
    request.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workerId]);

  const r = (data?.result ?? {}) as Record<string, unknown>;
  const tools = (r.tools ?? {}) as Record<string, unknown>;
  // On the docker runner, tofu and terraform live in the pinned images, not on the worker.
  const images = tools.images ? Object.keys(tools.images as object).map((k) => k.replace(":", " ")) : null;
  const jobs = Array.isArray(r.job_containers) ? (r.job_containers as string[]) : null;
  const disk = (r.disk ?? {}) as Record<string, number>;
  const logs = (r.recent_logs ?? []) as string[];
  const envNames = (r.env_var_names ?? []) as string[];
  if (data?.status === "failed")
    return (
      <div role="alert" className="flex flex-col gap-1">
        <p>The worker could not run the self-check.</p>
        {r.error != null && (
          <p className="text-[14px] text-muted">
            Reason: <span className="font-data text-[13px]">{readableError(r.error)}</span>
          </p>
        )}
      </div>
    );
  if (data?.status !== "done")
    return (
      <p className="text-muted" role="status">
        Waiting for the worker&apos;s next heartbeat…
      </p>
    );
  return (
    <div className="flex flex-col gap-2 font-data text-[13px]">
      <div>
        {r.agent_version != null && <>agent {String(r.agent_version)} · </>}platform {String(r.platform)} ·
        python {String(r.python)} · runner {String(r.runner)}
      </div>
      <div>
        {images ? (
          <>images {images.join(", ") || "none"}</>
        ) : (
          <>
            tofu {toolVersion(tools.tofu)} · terraform {toolVersion(tools.terraform)}
          </>
        )}{" "}
        · git {toolVersion(tools.git)}
      </div>
      {jobs && <div>job containers: {jobs.length ? jobs.join(" · ") : "none"}</div>}
      <div>
        disk {disk.free_gb} GB free of {disk.total_gb} GB ({disk.used_pct}% used)
      </div>
      <div className="text-muted">{envNames.length} environment variables (names only)</div>
      <div
        tabIndex={0}
        role="region"
        aria-label="Diagnostics output"
        className="max-h-[240px] overflow-auto rounded-base bg-sunken p-2"
      >
        {logs.length ? (
          logs.map((l, i) => <div key={i}>{l}</div>)
        ) : (
          <span className="text-muted">no recent agent log</span>
        )}
      </div>
    </div>
  );
}

function HttpDetail({ e }: { e: LogEntry }) {
  if (e.method === undefined || e.path === undefined) return null;
  const longPoll = e.path === LONG_POLL;
  const slow = !longPoll && (e.duration_ms ?? 0) > 1500;
  return (
    <>
      {e.method} {e.path}
      {e.status !== undefined && (
        <span className={e.status >= 500 ? "text-st-failed" : undefined}> → {e.status}</span>
      )}
      {e.duration_ms !== undefined && (
        <span className="text-muted">
          {" "}
          · {Math.round(e.duration_ms)}ms{longPoll ? " (long-poll)" : slow ? " (slow)" : ""}
        </span>
      )}
    </>
  );
}

function PlatformLogs({
  workerId,
  onWorker,
  level,
  onLevel: setLevel,
}: {
  workerId: string;
  onWorker: (v: string) => void;
  /** In the URL (`?logs_level=WARNING`): the health row links here filtered. */
  level: string;
  onLevel: (v: string) => void;
}) {
  const [q, setQ] = useState("");
  const params: Record<string, string> = {};
  if (level) params.level = level;
  if (workerId) params.worker_id = workerId;
  if (q) params.q = q;
  const { data, isError, error, refetch } = useQuery({
    queryKey: ["logs", level, workerId, q],
    queryFn: () => observability.logs(params),
    refetchInterval: 5000,
  });
  return (
    <Section
      title={<span id="platform-logs">Platform logs</span>}
      description="The API's recent log lines, newest first."
    >
      {isError && (
        <QueryError
          error={error}
          title={data ? "The lines below may be out of date" : "The platform logs could not be loaded"}
          onRetry={() => refetch()}
        />
      )}
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Level">
          <NativeSelect value={level} onChange={(e) => setLevel(e.target.value)}>
            <option value="">All levels</option>
            <option value="INFO">INFO and above</option>
            <option value="WARNING">WARNING and above</option>
            <option value="ERROR">ERROR and above</option>
          </NativeSelect>
        </Field>
        <Field label="Worker id">
          <Input value={workerId} onChange={(e) => onWorker(e.target.value)} />
        </Field>
        <Field label="Search">
          <Input value={q} onChange={(e) => setQ(e.target.value)} />
        </Field>
        <span className="pb-2 text-[13px] text-muted tabular-nums">{data?.total ?? 0} matches</span>
      </div>
      <div
        tabIndex={0}
        role="region"
        aria-label="Platform log entries"
        className="max-h-[460px] overflow-auto rounded-base border border-line bg-sunken p-2 font-data text-[13px] leading-[18px]"
      >
        {(data?.items ?? []).map((e, i) => (
          <div key={`${e.ts}-${i}`} className="whitespace-pre-wrap">
            <span className="text-muted">{e.ts.slice(11, 19)} </span>
            <span className={["ERROR", "CRITICAL"].includes(e.level) ? "text-st-failed" : "text-muted"}>
              {e.level.padEnd(8)}
            </span>
            <span className="text-muted">{e.logger} </span>
            {e.method !== undefined ? <HttpDetail e={e} /> : e.msg}
            {e.run_id ? <span className="text-muted"> run={shortId(String(e.run_id))}</span> : null}
            {e.worker_id ? <span className="text-muted"> worker={shortId(String(e.worker_id))}</span> : null}
          </div>
        ))}
        {data && data.items.length === 0 && <span className="text-muted">No matching log.</span>}
        {!data && !isError && <span className="text-muted">Loading…</span>}
      </div>
    </Section>
  );
}
