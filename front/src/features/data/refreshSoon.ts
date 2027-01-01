import type { QueryClient, QueryKey } from "@tanstack/react-query";

/** At most one re-read of a query per this delay, however many of its runs move at once. */
const REFRESH_GAP_MS = 2_000;

interface Refresh {
  last: number;
  timer?: ReturnType<typeof setTimeout>;
}
// Per client, shared by every component that shows the query: they all receive the same signals.
const refreshes = new WeakMap<QueryClient, Map<string, Refresh>>();

/** Refetch `queryKey` after a run moved: now, or once the gap since the last refetch has passed. */
export function refreshSoon(qc: QueryClient, queryKey: QueryKey): void {
  const byKey = refreshes.get(qc) ?? new Map<string, Refresh>();
  refreshes.set(qc, byKey);
  const name = JSON.stringify(queryKey);
  const r = byKey.get(name) ?? { last: 0 };
  byKey.set(name, r);
  if (r.timer !== undefined) return; // the refetch to come covers this signal too
  r.timer = setTimeout(
    () => {
      r.timer = undefined;
      r.last = Date.now();
      // A read in flight may predate the signal. Restarting it at each signal could starve it: let it
      // land, then read again.
      if (qc.isFetching({ queryKey }) > 0) refreshSoon(qc, queryKey);
      else void qc.invalidateQueries({ queryKey });
    },
    Math.max(0, r.last + REFRESH_GAP_MS - Date.now()),
  );
}
