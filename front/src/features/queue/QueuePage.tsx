import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { RunState } from "@/api/types";
import { useSpaces } from "@/app/SpaceContext";
import { useIsAdmin } from "@/auth/session";
import { useAllPoolLaunchSignals } from "@/features/workers/launchSignals";
import { RunStateBadge, StateBadge } from "@/identity/StateBadge";
import { age, formatDuration, isoLocal } from "@/lib/time";
import { QueryError } from "@/ui/ProblemBanner";
import { Banner, EmptyState, Input, PageHeader, Section, Skeleton, Table, Td, Th } from "@/ui/primitives";
import {
  blockerOf,
  matches,
  STUCK_AFTER_S,
  useQueueRows,
  waitedSeconds,
  type Blocker,
  type QueueRow,
} from "./queueModel";
import { shortId } from "@/lib/ids";

// The execution queue (DESIGN §5.5) — "why isn't my run starting?". Two machine groups and a single
// line for the runs that wait on a human (they are not in the machine queue).

function EnvName({ row }: { row: QueueRow }) {
  const { list } = useSpaces();
  if (!row.stack || !row.env)
    return <span className="text-muted">environment {shortId(row.entry.environment_id)}</span>;
  const space = list.find((s) => s.id === row.stack!.space_id);
  const label = (
    <>
      {row.stack.name} <span className="text-muted">/</span> {row.env.name}
    </>
  );
  if (!space) return <span className="font-medium">{label}</span>;
  return (
    <Link
      to={`/s/${encodeURIComponent(space.name)}/stacks/${encodeURIComponent(row.stack.name)}/envs/${encodeURIComponent(row.env.name)}`}
      className="cell-link"
    >
      {label}
    </Link>
  );
}

function RunCell({ row }: { row: QueueRow }) {
  return (
    <span className="inline-flex items-baseline gap-2 md:flex md:flex-col md:gap-0">
      <Link to={`/runs/${row.entry.run_id}`} className="cell-link font-data text-[13px]">
        {shortId(row.entry.run_id)}
      </Link>
      {row.run && <span className="text-[13px] text-muted">{row.run.type}</span>}
    </span>
  );
}

function State({ row }: { row: QueueRow }) {
  return row.run ? (
    <RunStateBadge run={row.run} compact />
  ) : (
    <StateBadge state={row.entry.state as RunState} outcome={null} compact />
  );
}

/** Why a waiting run has not started: a glyph, the reason in words, an error verbatim, where to look. */
export function BlockerReason({ blocker: b }: { blocker: Blocker }) {
  return (
    <span className="text-[14px]">
      {b.icon && (
        <b.icon size={13} strokeWidth={1.5} aria-hidden className="mr-1 inline align-[-2px] text-muted" />
      )}
      {b.text}
      {b.error && (
        <>
          {" — "}
          <span className="font-data text-[13px] break-words text-st-failed">{b.error}</span>
        </>
      )}
      {b.link && (
        <>
          {" → "}
          <Link to={b.link.to} className="link">
            {b.link.label}
          </Link>
        </>
      )}
    </span>
  );
}

interface Column {
  header: string;
  cell: (r: QueueRow) => ReactNode;
}

/** A table from md up; on a phone, one card per run with the same labelled fields (DESIGN §4.3). */
function QueueTable({ rows, columns }: { rows: QueueRow[]; columns: Column[] }) {
  return (
    <>
      <div className="overflow-x-auto max-md:hidden">
        <Table>
          <thead>
            <tr>
              {columns.map((c) => (
                <Th key={c.header}>{c.header}</Th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.entry.run_id}>
                {columns.map((c) => (
                  <Td key={c.header}>{c.cell(r)}</Td>
                ))}
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      <ul className="flex flex-col gap-2 md:hidden">
        {rows.map((r) => (
          <li key={r.entry.run_id} className="border-b border-line py-3 last:border-b-0">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              {columns.map((c) => (
                <div key={c.header} className="contents">
                  <dt className="eyebrow self-center text-muted">{c.header}</dt>
                  <dd className="min-w-0">{c.cell(r)}</dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
}

export function QueuePage() {
  const { spacePath } = useSpaces();
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const { rows, loading, error, loaded, updatedAt, retry, onlineWorkers } = useQueueRows();
  // `launching` / `launch_failed` follow the on-demand launches: an admin's queue re-reads on their
  // signals; everyone keeps the queue's poll.
  useAllPoolLaunchSignals(useIsAdmin());
  const now = new Date();
  const shown = rows.filter((r) => matches(r, q));
  const executing = shown.filter((r) => r.group === "executing");
  const waiting = shown.filter((r) => r.group === "waiting");
  const human = rows.filter((r) => r.group === "human").length;

  const executingColumns: Column[] = [
    { header: "Environment", cell: (r) => <EnvName row={r} /> },
    { header: "Run", cell: (r) => <RunCell row={r} /> },
    { header: "Phase", cell: (r) => <State row={r} /> },
    {
      header: "Worker",
      cell: (r) =>
        r.worker ? (
          <Link to={`/workers?worker=${encodeURIComponent(r.worker.name)}`} className="cell-link">
            {r.worker.name}
          </Link>
        ) : (
          <span className="font-data text-[13px] text-muted">
            {r.entry.worker_id ? shortId(r.entry.worker_id) : "—"}
          </span>
        ),
    },
    {
      header: "Running for",
      cell: (r) => {
        const since = r.run?.claimed_at ?? r.run?.created_at;
        return (
          <span className="text-muted tabular-nums">
            {since ? formatDuration((now.getTime() - new Date(since).getTime()) / 1000) : "—"}
          </span>
        );
      },
    },
  ];

  const waitingColumns: Column[] = [
    { header: "Environment", cell: (r) => <EnvName row={r} /> },
    { header: "Run", cell: (r) => <RunCell row={r} /> },
    { header: "State", cell: (r) => <State row={r} /> },
    {
      header: "Waiting for",
      cell: (r) => {
        const waited = waitedSeconds(r, now);
        if (waited === null) return <span className="text-muted">—</span>;
        const long = waited >= STUCK_AFTER_S;
        return (
          <span className={long ? "text-primary tabular-nums" : "text-muted tabular-nums"}>
            {age(r.run!.created_at, now)}
            {long && <span className="text-muted"> · over 2 min</span>}
          </span>
        );
      },
    },
    {
      header: "Why it has not started",
      cell: (r) => <BlockerReason blocker={blockerOf(r, rows, onlineWorkers, now)} />,
    },
  ];

  const count = (n: number) => <span className="text-[14px] font-normal text-muted tabular-nums">{n}</span>;

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-4">
        <PageHeader title="Queue" meta="Runs a worker is executing, and runs waiting for one." />

        <div className="flex flex-wrap items-center gap-2">
          <label className="max-md:w-full">
            <span className="sr-only">Filter</span>
            <Input
              type="search"
              value={q}
              placeholder="Filter by stack, env, worker, pool"
              onChange={(e) => {
                const next = new URLSearchParams(params);
                if (e.target.value) next.set("q", e.target.value);
                else next.delete("q");
                setParams(next, { replace: true });
              }}
              className="w-72 max-md:w-full"
            />
          </label>
        </div>
      </div>

      {error && (
        <QueryError
          error={error}
          title={
            loaded
              ? `The queue could not be refreshed — showing it as of ${isoLocal(new Date(updatedAt))}.`
              : "The queue could not be loaded."
          }
          onRetry={retry}
        />
      )}

      {human > 0 && (
        <Banner
          inline
          title={`${human} run${human > 1 ? "s" : ""} await${human > 1 ? "" : "s"} a human decision.`}
          action={
            <Link to={spacePath()} className="link text-[14px]">
              Open Overview
            </Link>
          }
        >
          <span className="text-muted">They are not in the machine queue until confirmed.</span>
        </Banner>
      )}

      {loading ? (
        <div aria-busy="true">
          <span role="status" className="sr-only">
            Loading…
          </span>
          <Skeleton className="h-32 w-full" />
        </div>
      ) : !loaded ? null : (
        <>
          <Section title={<span id="q-exec">Executing {count(executing.length)}</span>}>
            {executing.length === 0 ? (
              <p className="text-muted">No run is executing{q ? " for this filter" : ""}.</p>
            ) : (
              <QueueTable rows={executing} columns={executingColumns} />
            )}
          </Section>

          <Section title={<span id="q-wait">Waiting for a worker {count(waiting.length)}</span>}>
            {waiting.length === 0 ? (
              rows.length === 0 && !q && !error ? (
                <EmptyState title="The queue is empty.">
                  Nothing is executing or waiting for a worker.
                </EmptyState>
              ) : (
                <p className="text-muted">No run is waiting{q ? " for this filter" : ""}.</p>
              )
            ) : (
              <QueueTable rows={waiting} columns={waitingColumns} />
            )}
          </Section>
        </>
      )}
    </div>
  );
}
