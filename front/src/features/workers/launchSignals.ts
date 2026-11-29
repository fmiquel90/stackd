import { useQuery, useQueryClient } from "@tanstack/react-query";
import { pools } from "@/api/resources";
import { useLiveSignals } from "@/api/stream";

// On-demand launches over the WebSocket (SPECS §5.3, §7.6): every launch change sends a
// `launch_event` on its pool's channel (`pool:<id>`, admins only). It invalidates the pool's
// launches and the queue, whose `launching` / `launch_failed` reasons follow the launches.

export const launchesKey = (poolId: string) => ["worker-pool-launches", poolId] as const;

export function usePoolLaunchSignals(poolIds: string[]): void {
  const qc = useQueryClient();
  useLiveSignals(
    poolIds.map((id) => `pool:${id}`),
    (s) => {
      if (s.kind !== "launch_event") return;
      void qc.invalidateQueries({ queryKey: launchesKey(String(s.pool_id)) });
      void qc.invalidateQueries({ queryKey: ["queue"] });
    },
  );
}

/** Every pool's launch signals, for an admin (the pools are admin data); nothing otherwise. */
export function useAllPoolLaunchSignals(isAdmin: boolean): void {
  const { data } = useQuery({ queryKey: ["worker-pools"], queryFn: pools.list, enabled: isAdmin });
  usePoolLaunchSignals(isAdmin ? (data ?? []).map((p) => p.id) : []);
}
