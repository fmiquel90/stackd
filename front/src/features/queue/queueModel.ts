import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CircleX, Hourglass, Rocket, type LucideIcon } from "lucide-react";
import { observability, queue, stacks } from "@/api/resources";
import type { Environment, HealthWorker, QueueEntry, Stack } from "@/api/types";
import { useAllEnvironments } from "@/features/data/environments";
import { shortId } from "@/lib/ids";
import { formatDuration } from "@/lib/time";

// The execution queue (DESIGN §5.5): `/queue` gives each run's type, state and times; names come from
// the stack and environment lists, worker names from `/health`. Never a request per row.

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

/** How many runs wait for a worker for over 2 minutes: the nav badge, which needs no names. A bulk
 *  plan's runs are meant to wait: they go after everyone else's. */
export function stuckCount(entries: QueueEntry[], now: Date = new Date()): number {
  return entries.filter(
    (e) => !e.bulk_plan_id && groupOf(e.state) === "waiting" && waitedSeconds(e, now) >= STUCK_AFTER_S,
  ).length;
}

/** Seconds a waiting run has waited, from its creation. */
export function waitedSeconds(entry: Pick<QueueEntry, "created_at">, now: Date = new Date()): number {
  return Math.max(0, (now.getTime() - new Date(entry.created_at).getTime()) / 1000);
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

export function useQueueRows() {
  const list = useQuery({ queryKey: ["queue"], queryFn: queue.list, refetchInterval: 3_000 });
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
  const envList = useAllEnvironments();
  const envs = envList.data ?? [];
  const workers = health.data?.workers.items ?? [];
  const rows: QueueRow[] = entries.map((entry) => {
    const env = envs.find((e) => e.id === entry.environment_id);
    return {
      entry,
      group: groupOf(entry.state)!,
      env,
      stack: env ? stackList.data?.find((s) => s.id === env.stack_id) : undefined,
      worker: entry.worker_id ? workers.find((w) => w.id === entry.worker_id) : undefined,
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
