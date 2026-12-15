import { useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { CircleX, Hourglass, Rocket, type LucideIcon } from "lucide-react";
import { observability, queue, runs, stacks } from "@/api/resources";
import type { Environment, HealthWorker, QueueEntry, Run, Stack } from "@/api/types";
import { shortId } from "@/lib/ids";
import { formatDuration } from "@/lib/time";

// The execution queue (DESIGN §5.5): `/queue` returns ids only, so names come from the stack and
// environment lists, worker names from `/health`, and ages from one `runs.get` per row.

export const EXECUTING = ["preparing", "planning", "checking", "applying", "running"] as const;
export const WAITING = ["queued", "confirmed"] as const;
/** A waiting run older than this counts in the nav badge. */
export const STUCK_AFTER_S = 120;

export type Group = "executing" | "waiting" | "human";

export function groupOf(state: string): Group | null {
  if ((EXECUTING as readonly string[]).includes(state)) return "executing";
  if ((WAITING as readonly string[]).includes(state)) return "waiting";
  if (state === "unconfirmed") return "human";
  return null;
}

export interface QueueRow {
  entry: QueueEntry;
  group: Group;
  run: Run | undefined;
  stack: Stack | undefined;
  env: Environment | undefined;
  worker: HealthWorker | undefined;
}

export interface Blocker {
  /** The reason in words (DESIGN §5.5) — never a bare code. */
  text: string;
  /** Where to look next. */
  link?: { to: string; label: string };
  /** A glyph beside the words, so the reason never rests on colour (DESIGN §7). */
  icon?: LucideIcon;
  /** An error behind the reason, verbatim (a launch's failure). */
  error?: string;
}

/** Why a waiting run has not started, in words. `rows` lets "another run is active" name that run. */
export function blockerOf(
  row: QueueRow,
  rows: QueueRow[],
  onlineWorkers: number | null,
  now: Date = new Date(),
): Blocker {
  const { entry } = row;
  switch (entry.blocking_reason) {
    case "active_run": {
      const holder = rows.find(
        (r) =>
          r.entry.environment_id === entry.environment_id &&
          r.entry.run_id !== entry.run_id &&
          r.group !== "waiting",
      );
      return {
        // An unconfirmed plan holds the environment too (SPECS §3.5): the wait is on a person.
        text:
          holder?.group === "human"
            ? "a plan on this environment awaits a human decision"
            : "another run is active on this environment",
        link: holder
          ? { to: `/runs/${holder.entry.run_id}`, label: `run ${shortId(holder.entry.run_id)}` }
          : undefined,
      };
    }
    case "env_locked":
      // `Environment.locked`, the env's own lock — not the state lock a running job holds.
      return { text: "the environment is locked" };
    case "claim_backoff": {
      const n = entry.claim_attempts;
      const failures = `${n} transient failure${n === 1 ? "" : "s"} preparing its job`;
      const left = entry.claimable_after
        ? (new Date(entry.claimable_after).getTime() - now.getTime()) / 1000
        : 0;
      return {
        text: `backing off after ${failures} — ${left >= 1 ? `next try in ${formatDuration(left)}` : "next try at the next worker poll"}`,
        icon: Hourglass,
      };
    }
    case "no_compatible_worker":
      return { text: "no worker matches this run's labels", link: { to: "/workers", label: "workers" } };
    // Only an on-demand pool can take it (SPECS §7.6).
    case "launching":
      return {
        text: "starting an on-demand worker",
        error: entry.launch_error ? `last wake-up failed: ${entry.launch_error}` : undefined,
        link: { to: "/workers", label: "workers" },
        icon: Rocket,
      };
    case "launch_failed":
      return {
        text: "the on-demand worker launch failed",
        error: entry.launch_error ?? undefined,
        link: { to: "/workers", label: "workers" },
        icon: CircleX,
      };
    case "apply_affinity_hold":
      return {
        text: row.worker
          ? `apply affinity reservation (worker ${row.worker.name})`
          : "apply affinity reservation (the planning worker gets the apply first)",
      };
    case null:
      if (onlineWorkers === 0)
        return { text: "no worker is online", link: { to: "/workers", label: "workers" } };
      return { text: "claimable — waiting for the next worker poll" };
    default:
      return { text: entry.blocking_reason };
  }
}

/** Seconds a waiting run has waited (from its creation), null while its run is not loaded. */
export function waitedSeconds(row: QueueRow, now: Date = new Date()): number | null {
  if (!row.run) return null;
  return Math.max(0, (now.getTime() - new Date(row.run.created_at).getTime()) / 1000);
}

export function matches(row: QueueRow, q: string): boolean {
  if (!q) return true;
  const hay = [
    row.stack?.name,
    row.env?.name,
    row.stack && row.env ? `${row.stack.name}/${row.env.name}` : null,
    row.entry.run_id,
    row.worker?.name,
    row.worker?.pool,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((t) => hay.includes(t));
}

export function useQueueRows(pollMs = 3_000) {
  const list = useQuery({ queryKey: ["queue"], queryFn: queue.list, refetchInterval: pollMs });
  // A failed poll with nothing loaded yet resets the query to "pending" at the next poll, which
  // would flip the page between the error and a skeleton every 3 s: the error is kept until a poll
  // succeeds.
  // Adjusted while rendering (React's pattern for state derived from a changing input), not in an effect.
  const [stickyError, setStickyError] = useState<Error | null>(null);
  if (list.error && list.error !== stickyError) setStickyError(list.error);
  else if (!list.error && list.status === "success" && stickyError) setStickyError(null);
  const stackList = useQuery({ queryKey: ["stacks"], queryFn: stacks.list });
  const health = useQuery({ queryKey: ["health"], queryFn: observability.health, refetchInterval: 15_000 });
  const entries = (list.data ?? []).filter((e) => groupOf(e.state) !== null);
  const stackIds = [...new Set((stackList.data ?? []).map((s) => s.id))];
  const envQueries = useQueries({
    queries: stackIds.map((id) => ({
      queryKey: ["environments", id],
      queryFn: () => stacks.environments(id),
    })),
  });
  // Runs that will not show in a table (the human group is a count only) are not fetched.
  const runQueries = useQueries({
    queries: entries
      .filter((e) => groupOf(e.state) !== "human")
      .map((e) => ({ queryKey: ["run", e.run_id], queryFn: () => runs.get(e.run_id), staleTime: 10_000 })),
  });
  const envs = envQueries.flatMap((q) => q.data ?? []);
  const runById = new Map(runQueries.flatMap((q) => (q.data ? [[q.data.id, q.data] as const] : [])));
  const workers = health.data?.workers.items ?? [];
  const rows: QueueRow[] = entries.map((entry) => {
    const env = envs.find((e) => e.id === entry.environment_id);
    const run = runById.get(entry.run_id);
    const workerId = entry.worker_id ?? run?.worker_id ?? null;
    return {
      entry,
      group: groupOf(entry.state)!,
      run,
      env,
      stack: env ? stackList.data?.find((s) => s.id === env.stack_id) : undefined,
      worker: workerId ? workers.find((w) => w.id === workerId) : undefined,
    };
  });
  const error = (list.error as Error | null) ?? stickyError;
  return {
    rows,
    loading: list.isLoading && !error,
    error,
    /** The queue was loaded at least once: with an error, the rows are the last good ones. */
    loaded: list.data !== undefined,
    updatedAt: list.dataUpdatedAt,
    retry: () => void list.refetch(),
    onlineWorkers: health.data ? health.data.workers.online : null,
  };
}
