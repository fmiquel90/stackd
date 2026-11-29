import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { pools } from "@/api/resources";
import type { WorkerLaunch } from "@/api/types";
import { shortId } from "@/lib/ids";
import { Badge, CopyButton, RelativeTime, Skeleton, Table, Td, Th } from "@/ui/primitives";
import { ProblemBanner } from "@/ui/ProblemBanner";
import { ACTIVE_LAUNCH, LAUNCH_STATE } from "./poolLaunchModel";

// A pool's recent on-demand launches (DESIGN §5.9, SPECS §7.6). No WebSocket channel carries them:
// the list polls while it is open — every 5 s while a launch is still moving, every 30 s otherwise
// (a new launch can start at any scheduler pass). Closed, it does not poll at all.

const LIMIT = 20;
const ACTIVE_POLL_MS = 5_000;
const IDLE_POLL_MS = 30_000;

export const launchesKey = (poolId: string) => ["worker-pool-launches", poolId] as const;

export function launchPollMs(launches: WorkerLaunch[] | undefined): number {
  return launches?.some((l) => ACTIVE_LAUNCH.includes(l.state)) ? ACTIVE_POLL_MS : IDLE_POLL_MS;
}

/** A task ARN reads by its last segment (the task id); anything else is cut in the middle. */
export function shortExternalId(id: string): string {
  if (id.includes("/")) return `…/${id.split("/").pop()}`;
  return id.length > 24 ? `${id.slice(0, 12)}…${id.slice(-8)}` : id;
}

export function LaunchStateBadge({ state }: { state: WorkerLaunch["state"] }) {
  const s = LAUNCH_STATE[state];
  return (
    <Badge tone={s.tone} glyph={s.glyph} title={s.help}>
      {s.label}
    </Badge>
  );
}

function Steps({ l }: { l: WorkerLaunch }) {
  const steps = (
    [
      ["launched", l.launched_at],
      ["registered", l.registered_at],
      [l.state === "failed" ? "failed" : "finished", l.finished_at],
    ] as const
  ).filter(([, at]) => at);
  if (!steps.length) return <span className="text-muted">—</span>;
  return (
    <span className="flex flex-col">
      {steps.map(([label, at]) => (
        <span key={label} className="whitespace-nowrap">
          <span className="text-muted">{label} </span>
          <RelativeTime value={at} />
        </span>
      ))}
    </span>
  );
}

export function PoolLaunches({
  poolId,
  poolName,
  workerName,
  onWorkerLogs,
}: {
  poolId: string;
  poolName: string;
  workerName: (id: string) => string | undefined;
  onWorkerLogs: (workerId: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { data, error, isLoading } = useQuery({
    queryKey: launchesKey(poolId),
    queryFn: () => pools.launches(poolId, LIMIT),
    refetchInterval: (q) => launchPollMs(q.state.data),
  });
  useEffect(() => {
    // Opened from a one-shot worker's badge, the list may be far below: bring it into view.
    ref.current?.scrollIntoView?.({ block: "nearest" });
  }, []);

  return (
    <div
      ref={ref}
      id={`pool-launches-${poolId}`}
      className="flex flex-col gap-2 border-t border-line px-3 py-2"
    >
      <span className="eyebrow text-muted">Recent launches · {poolName}</span>
      {isLoading ? (
        <Skeleton className="h-16 w-full" />
      ) : error ? (
        <ProblemBanner error={error} title="Could not load the launches" />
      ) : !data?.length ? (
        <p className="text-[12px] text-muted">
          No launch yet. One starts when a run only this pool can take is waiting.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <Table className="text-[12px]">
            <thead>
              <tr>
                <Th>State</Th>
                <Th>Created</Th>
                <Th>Progress</Th>
                <Th>Wake-ups</Th>
                <Th>Task</Th>
                <Th>Worker</Th>
                <Th>Run</Th>
                <Th>Error</Th>
              </tr>
            </thead>
            <tbody>
              {data.map((l) => (
                <tr key={l.id} className="align-top">
                  <Td className="align-top">
                    <LaunchStateBadge state={l.state} />
                  </Td>
                  <Td className="align-top">
                    <RelativeTime value={l.created_at} />
                  </Td>
                  <Td className="align-top font-data">
                    <Steps l={l} />
                  </Td>
                  <Td className="align-top font-data">{l.wakeups}</Td>
                  <Td className="align-top">
                    {l.external_id ? (
                      <span className="inline-flex items-center gap-0.5">
                        <span className="font-data" title={l.external_id}>
                          {shortExternalId(l.external_id)}
                        </span>
                        <CopyButton value={l.external_id} label="Copy the task id" />
                      </span>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </Td>
                  <Td className="align-top">
                    {l.worker_id ? (
                      <button
                        type="button"
                        className="cell-link font-data"
                        title="Show its platform logs"
                        onClick={() => onWorkerLogs(l.worker_id!)}
                      >
                        {workerName(l.worker_id) ?? shortId(l.worker_id)}
                      </button>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </Td>
                  <Td className="align-top">
                    {l.run_id ? (
                      <Link to={`/runs/${l.run_id}`} className="cell-link font-data">
                        {shortId(l.run_id)}
                      </Link>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </Td>
                  <Td className="max-w-[320px] align-top">
                    {l.error ? (
                      <span className="font-data break-words text-st-failed">
                        {l.state === "pending" ? `last wake-up: ${l.error}` : l.error}
                      </span>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </div>
  );
}
