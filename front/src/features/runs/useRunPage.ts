import { useEffect, useMemo, useRef } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { comments, environments, graphApi, queue, runs, stacks, tiers, users } from "@/api/resources";
import { useLiveSignals } from "@/api/stream";
import type { LogChunk, Run, RunState } from "@/api/types";
import { useAnnounce } from "@/app/announcer";
import { useSession } from "@/auth/session";
import { downstreamOf } from "@/lib/cascade";
import { mergeChunks, PHASE_ORDER } from "@/lib/logModel";
import { isTerminal } from "@/lib/runOutcome";
import { parsePlan } from "@/lib/planParse";
import { useLogModel } from "@/identity/LogViewer";
import type { CascadeItem } from "@/identity/TypeToConfirm";
import { shortId } from "@/lib/ids";
import { canApply } from "@/lib/envSummary";

// Everything the run page shows (DESIGN §5.2). Queries are the source of truth; WS signals invalidate
// them — except logs, which are appended incrementally with `after_seq` (DESIGN §6, SPECS §5.3).

const NO_LOGS: LogChunk[] = [];

export function useRunPage(runId: string) {
  const qc = useQueryClient();
  const announce = useAnnounce();
  const me = useSession().data ?? null;

  const run = useQuery({
    queryKey: ["run", runId],
    queryFn: () => runs.get(runId),
    // Fallback while the socket is down; the WS signal is what normally refreshes it.
    refetchInterval: (q) => (q.state.data && !isTerminal(q.state.data.state) ? 15_000 : false),
  });
  const envId = run.data?.environment_id;
  const env = useQuery({
    queryKey: ["environment", envId],
    queryFn: () => environments.get(envId!),
    enabled: !!envId,
  });
  const stack = useQuery({
    queryKey: ["stack", env.data?.stack_id],
    queryFn: () => stacks.get(env.data!.stack_id),
    enabled: !!env.data?.stack_id,
  });
  const catalog = useQuery({ queryKey: ["tiers"], queryFn: tiers.list });
  const people = useQuery({ queryKey: ["mentionable"], queryFn: users.mentionable, staleTime: 5 * 60_000 });
  const logs = useQuery({
    queryKey: ["run-logs", runId],
    queryFn: () => runs.logs(runId),
    // Caught up incrementally below, never refetched whole on a reconnect (api/stream.ts).
    meta: { streamed: true },
  });
  const threads = useQuery({ queryKey: ["run-comments", runId], queryFn: () => comments.list(runId) });
  const graph = useQuery({ queryKey: ["graph"], queryFn: graphApi.get, staleTime: 60_000 });
  const stackList = useQuery({ queryKey: ["stacks"], queryFn: stacks.list });
  const queued = run.data?.state === "queued" || run.data?.state === "confirmed";
  // The run holding this queued run's environment, and the first run queued behind this one
  // (backend fields; the page falls back to the env's runs list when they are absent).
  const blockerId = run.data?.state === "queued" ? (run.data.blocked_by_run_id ?? null) : null;
  const blocker = useQuery({
    queryKey: ["run", blockerId],
    queryFn: () => runs.get(blockerId!),
    enabled: !!blockerId,
  });
  const waitingIds = run.data?.state === "unconfirmed" ? (run.data.waiting_run_ids ?? []) : [];
  const waitingRuns = useQueries({
    queries: waitingIds.map((id) => ({ queryKey: ["run", id], queryFn: () => runs.get(id) })),
  }).flatMap((q) => q.data ?? []);
  // A plan that may be applied matters more than a pull request's or a drift check queued before it.
  const waiting = (waitingRuns.find(canApply) ?? waitingRuns[0] ?? null) as Run | null;
  // A dependency-triggered run: the upstream run whose apply caused it.
  const parentId = run.data?.parent_run_id ?? null;
  const parent = useQuery({
    queryKey: ["run", parentId],
    queryFn: () => runs.get(parentId!),
    enabled: !!parentId,
    staleTime: 60_000,
  });
  const queueList = useQuery({
    queryKey: ["queue"],
    queryFn: queue.list,
    enabled: queued,
    refetchInterval: queued ? 10_000 : false,
  });

  // Incremental log fetch, from the highest seq we hold: one request in flight per phase. A signal
  // that lands meanwhile — or while the whole log is (re)loading, whose answer would overwrite ours —
  // marks the phase dirty, and it is fetched again once that request settles. Keyed `run:phase`:
  // the page stays mounted from one run to another.
  const inflight = useRef(new Set<string>());
  const dirty = useRef(new Set<string>());
  const fetchLogs = async (phase: string) => {
    const key = ["run-logs", runId];
    const id = `${runId}:${phase}`;
    if (inflight.current.has(id) || qc.getQueryData(key) === undefined || qc.isFetching({ queryKey: key })) {
      dirty.current.add(id);
      return;
    }
    inflight.current.add(id);
    try {
      do {
        dirty.current.delete(id);
        const have = qc.getQueryData<LogChunk[]>(key) ?? [];
        const after = Math.max(-1, ...have.filter((c) => c.phase === phase).map((c) => c.seq));
        const fresh = await runs.logsAfter(runId, phase, after);
        qc.setQueryData<LogChunk[]>(key, (old) => mergeChunks(old ?? [], fresh));
      } while (dirty.current.has(id));
    } finally {
      inflight.current.delete(id);
    }
  };
  // Signals missed on a reconnect, last chunks shipped around the terminal event: every phase.
  const fetchAllLogs = () => {
    const have = qc.getQueryData<LogChunk[]>(["run-logs", runId]) ?? [];
    for (const phase of new Set([...PHASE_ORDER, ...have.map((c) => c.phase)])) void fetchLogs(phase);
  };
  useEffect(() => {
    if (logs.isFetching || !logs.isSuccess) return;
    const prefix = `${runId}:`;
    for (const id of [...dirty.current]) if (id.startsWith(prefix)) void fetchLogs(id.slice(prefix.length));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fetchLogs reads refs and the cache only
  }, [logs.isFetching, logs.isSuccess, runId]);

  useLiveSignals([`run:${runId}`], (s) => {
    if (s.kind === "resync") {
      fetchAllLogs();
      return;
    }
    if (!("run_id" in s) || s.run_id !== runId) return;
    if (s.kind === "log" && typeof s.phase === "string") void fetchLogs(s.phase);
    else if (s.kind === "comment_event") qc.invalidateQueries({ queryKey: ["run-comments", runId] });
    else if (s.kind === "run_event") {
      qc.invalidateQueries({ queryKey: ["run", runId] });
      if (envId) {
        qc.invalidateQueries({ queryKey: ["environment", envId] });
        qc.invalidateQueries({ queryKey: ["env-runs", envId] });
      }
      if (typeof s.to_state === "string" && isTerminal(s.to_state as RunState)) fetchAllLogs();
    }
  });

  // Polite announcement of state changes (DESIGN §7) — never a focus move.
  const lastState = useRef<string | null>(null);
  useEffect(() => {
    const st = run.data?.state;
    if (!st) return;
    if (lastState.current && lastState.current !== st) announce(`Run is now ${st}.`);
    lastState.current = st;
  }, [run.data?.state, announce]);

  const emailOf = useMemo(() => {
    const m = new Map((people.data ?? []).map((u) => [u.id, u.email]));
    return (id: string | null | undefined) => (id ? (m.get(id) ?? null) : null);
  }, [people.data]);

  const logModel = useLogModel(logs.data ?? NO_LOGS);
  // `logModel.plan` keeps its identity while apply lines stream in, so the plan is parsed once — and
  // only after planning: until then `tofu show` may still be streaming the section.
  const planText = run.data?.state === "planning" || !logModel.plan.length ? null : logModel.plan;
  const parsed = useMemo(() => (planText ? parsePlan(planText) : null), [planText]);

  const cascade = useMemo<CascadeItem[]>(() => {
    if (!graph.data || !envId) return [];
    const nodes = new Map(graph.data.nodes.map((n) => [n.id, n]));
    const stackName = new Map((stackList.data ?? []).map((s) => [s.id, s.name]));
    return downstreamOf(envId, graph.data.edges).map((step) => {
      const n = nodes.get(step.envId);
      return {
        envId: step.envId,
        label: n ? `${stackName.get(n.stack_id) ?? "?"}/${n.name}` : shortId(step.envId),
        likelihood: step.likelihood,
        mock: step.mockDefined,
      };
    });
  }, [graph.data, envId, stackList.data]);

  const queueEntry = queueList.data?.find((q) => q.run_id === runId) ?? null;
  // Upstream envs whose dependency edge carries a mock: where a placeholder value would come from.
  const mockUpstreams = useMemo(() => {
    if (!graph.data || !envId) return [] as { envId: string; label: string }[];
    const nodes = new Map(graph.data.nodes.map((n) => [n.id, n]));
    const stackName = new Map((stackList.data ?? []).map((s) => [s.id, s.name]));
    return graph.data.edges
      .filter((e) => e.downstream === envId && e.has_mock)
      .map((e) => {
        const n = nodes.get(e.upstream);
        return {
          envId: e.upstream,
          label: n ? `${stackName.get(n.stack_id) ?? "?"}/${n.name}` : shortId(e.upstream),
        };
      });
  }, [graph.data, envId, stackList.data]);

  return {
    me,
    run: run.data ?? null,
    runError: run.error,
    refetchRun: () => {
      void run.refetch();
      if (env.isError) void env.refetch();
    },
    envError: env.error,
    env: env.data ?? null,
    stack: stack.data ?? null,
    tier: catalog.data?.find((t) => t.name === env.data?.tier),
    tiersLoaded: catalog.isSuccess,
    logs: logs.data ?? NO_LOGS,
    /** The logs (hence the plan) could not be loaded — never "no plan output". */
    logsError: logs.isError && logs.data === undefined ? logs.error : null,
    logsLoading: logs.isPending,
    refetchLogs: () => void logs.refetch(),
    logModel,
    threads: threads.data ?? [],
    planText,
    parsed,
    cascade,
    queueEntry,
    queueLoaded: queueList.isSuccess,
    blocker: blocker.data ?? null,
    waiting,
    parent: parent.data ?? null,
    mockUpstreams,
    people: people.data ?? [],
    emailOf,
  };
}
