import { useMemo } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { spaces, tiers } from "@/api/resources";
import { useLiveSignals } from "@/api/stream";
import type { Environment, Run, Stack, TierDef, User } from "@/api/types";
import { summarizeEnv, type EnvSummary } from "@/lib/envSummary";
import { runRights, whoMayConfirm, type RunRights } from "@/lib/permissions";

// Every environment of a space with its summary (DESIGN §2.3) — the data behind the overview matrix,
// the attention zone, the graph, the sidebar's count and the run page's "next decision". One request
// for the whole space (SPECS §12). Kept fresh by one WebSocket subscription per env; the poll is only
// the fallback while the socket is down.

export interface EnvEntry {
  stack: Stack;
  env: Environment;
  tier: TierDef | undefined;
  /** The runs that decide the env's state — active, queued, last outcomes — not its history. */
  runs: Run[];
  summary: EnvSummary;
  /** Rights of the viewer on the env's pending run (null when nothing is pending). */
  rights: RunRights | null;
  /** "an approver with tier prod other than …" for a pending run. */
  whoMayConfirm: string | null;
}

export interface SpaceEnvs {
  entries: EnvEntry[];
  stacks: Stack[];
  loading: boolean;
  /** The last read failed. With entries, they are the last good ones, read at `updatedAt`. */
  error: Error | null;
  /** The space was read at least once: no stack then means no stack. */
  loaded: boolean;
  updatedAt: number;
  retry: () => void;
  /** Entries whose pending run the viewer may confirm, oldest first. */
  needsYou: EnvEntry[];
}

const POLL_MS = 60_000;
/** At most one re-read of a space per this delay, however many of its runs move at once. */
const REFRESH_GAP_MS = 2_000;

export const SPACE_OVERVIEW = "space-overview";

/** An environment or a stack changed: refetch every list that shows them. */
export function refreshEnvironments(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: [SPACE_OVERVIEW] });
  void qc.invalidateQueries({ queryKey: ["environments"] });
}

interface Refresh {
  last: number;
  timer?: ReturnType<typeof setTimeout>;
}
// Per client, shared by every component that shows the space: they all receive the same signals.
const refreshes = new WeakMap<QueryClient, Map<string, Refresh>>();

/** Refetch the space after a run moved: now, or once the gap since the last refetch has passed. */
function refreshSoon(qc: QueryClient, spaceId: string): void {
  const bySpace = refreshes.get(qc) ?? new Map<string, Refresh>();
  refreshes.set(qc, bySpace);
  const r = bySpace.get(spaceId) ?? { last: 0 };
  bySpace.set(spaceId, r);
  if (r.timer !== undefined) return; // the refetch to come covers this signal too
  const queryKey = [SPACE_OVERVIEW, spaceId];
  r.timer = setTimeout(
    () => {
      r.timer = undefined;
      r.last = Date.now();
      // A read in flight may predate the signal. Restarting it at each signal could starve it: let it
      // land, then read again.
      if (qc.isFetching({ queryKey }) > 0) refreshSoon(qc, spaceId);
      else void qc.invalidateQueries({ queryKey });
    },
    Math.max(0, r.last + REFRESH_GAP_MS - Date.now()),
  );
}

export function useSpaceEnvs(spaceId: string | null | undefined, me: User | null | undefined): SpaceEnvs {
  const qc = useQueryClient();
  const overview = useQuery({
    queryKey: [SPACE_OVERVIEW, spaceId],
    queryFn: () => spaces.overview(spaceId!),
    enabled: !!spaceId,
    // Polling a space that never loaded would flip the page between its error and a skeleton: the
    // retry button and the socket's reconnect read it again.
    refetchInterval: (q) => (q.state.data ? POLL_MS : false),
  });
  const catalog = useQuery({ queryKey: ["tiers"], queryFn: tiers.list });
  const { data } = overview;

  useLiveSignals(
    (data?.environments ?? []).map((env) => `environment:${env.id}`),
    (s) => {
      if (s.kind !== "run_event" || typeof s.run_id !== "string") return;
      if (spaceId) refreshSoon(qc, spaceId);
      void qc.invalidateQueries({ queryKey: ["run", s.run_id] });
    },
  );

  const entries = useMemo<EnvEntry[]>(() => {
    const stackById = new Map((data?.stacks ?? []).map((s) => [s.id, s]));
    return (data?.environments ?? []).flatMap((env) => {
      const stack = stackById.get(env.stack_id);
      if (!stack) return [];
      const summary = summarizeEnv(env, env.runs);
      const tier = catalog.data?.find((t) => t.name === env.tier);
      const pending = summary.primary?.state === "unconfirmed" ? summary.primary : null;
      const rights = pending && me ? runRights(pending, env, tier, me) : null;
      return {
        stack,
        env,
        tier,
        runs: env.runs,
        summary,
        rights,
        whoMayConfirm: pending && rights ? whoMayConfirm(pending, env, rights) : null,
      };
    });
  }, [data, catalog.data, me]);

  const needsYou = useMemo(
    () =>
      entries
        .filter((e) => e.rights?.needsYou)
        .sort((a, b) => a.summary.primary!.created_at.localeCompare(b.summary.primary!.created_at)),
    [entries],
  );

  return {
    entries,
    stacks: data?.stacks ?? NO_STACKS,
    loading: overview.isLoading,
    error: overview.error,
    loaded: data !== undefined,
    updatedAt: overview.dataUpdatedAt,
    retry: () => void overview.refetch(),
    needsYou,
  };
}

const NO_STACKS: Stack[] = [];
