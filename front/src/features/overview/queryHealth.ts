import { useCallback, useMemo, useSyncExternalStore } from "react";
import { notifyManager, useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { Stack } from "@/api/types";
import type { EnvEntry } from "@/features/data/spaceEnvs";

// Which of the space's queries failed (DESIGN §2.3, UX review #1): the overview's data hook folds a
// failed query into "no data", which would render "Never run" cells and an empty attention zone.
// This reads the same cache entries — no extra request — so the page can say "couldn't load"
// instead, and retry exactly what failed.

export interface QueryHealth {
  /** `/stacks` failed and nothing is cached: the stack list is unknown. */
  stacksError: unknown;
  /** Stacks whose environment list failed (nothing cached). */
  failedStacks: Set<string>;
  /** Environments whose run list failed (nothing cached). */
  failedEnvs: Set<string>;
  /** The first error, for the banner's sentence. */
  firstError: unknown;
  /** Refetch every failed query. */
  retry: () => void;
}

const failed = (state: { status: string; data: unknown } | undefined) =>
  state?.status === "error" && state.data === undefined;

export function useQueryHealth(stacks: Stack[], entries: EnvEntry[]): QueryHealth {
  const qc = useQueryClient();
  const keys = useMemo<{ id: string; kind: "stacks" | "stack" | "env"; key: QueryKey }[]>(
    () => [
      { id: "", kind: "stacks", key: ["stacks"] },
      ...stacks.map((s) => ({ id: s.id, kind: "stack" as const, key: ["environments", s.id] })),
      ...entries.map((e) => ({ id: e.env.id, kind: "env" as const, key: ["env-runs", e.env.id] })),
    ],
    [stacks, entries],
  );
  // A primitive snapshot (the ids that failed), so the store only re-renders on a change.
  const snapshot = useCallback(
    () =>
      keys
        .filter((k) => failed(qc.getQueryState(k.key)))
        .map((k) => `${k.kind}:${k.id}`)
        .join(","),
    [keys, qc],
  );
  // The cache notifies synchronously, also while another component renders (a query is added):
  // defer to TanStack's own scheduler so this never updates the page mid-render.
  const subscribe = useCallback(
    (cb: () => void) => qc.getQueryCache().subscribe(() => notifyManager.schedule(cb)),
    [qc],
  );
  const sig = useSyncExternalStore(subscribe, snapshot, snapshot);

  return useMemo(() => {
    const ids = sig ? sig.split(",") : [];
    const failedKeys = keys.filter((k) => ids.includes(`${k.kind}:${k.id}`));
    const errorOf = (key: QueryKey) => qc.getQueryState(key)?.error;
    return {
      stacksError: ids.includes("stacks:") ? errorOf(["stacks"]) : null,
      failedStacks: new Set(failedKeys.filter((k) => k.kind === "stack").map((k) => k.id)),
      failedEnvs: new Set(failedKeys.filter((k) => k.kind === "env").map((k) => k.id)),
      firstError: failedKeys.length ? errorOf(failedKeys[0].key) : null,
      retry: () => {
        for (const k of failedKeys) void qc.refetchQueries({ queryKey: k.key, exact: true });
      },
    };
  }, [sig, keys, qc]);
}
