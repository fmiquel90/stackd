import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ApiError } from "@/api/client";
import { bulkPlans, runs as runsApi, type BulkPlanRun } from "@/api/resources";
import { useLiveSignals } from "@/api/stream";
import { useEntitySpace, useSpaces } from "@/app/SpaceContext";
import { refreshSoon } from "@/features/data/refreshSoon";
import { blockerOf, useQueueRows } from "@/features/queue/queueModel";
import { summaryText } from "@/features/rollouts/rolloutModel";
import { Button } from "@/ui/Button";
import { ConfirmPopover } from "@/ui/ConfirmPopover";
import { Badge, EmptyState, PageHeader, RelativeTime, Skeleton, Table, Td, Th } from "@/ui/primitives";
import { ProblemBanner, QueryError } from "@/ui/ProblemBanner";
import {
  environmentsText,
  failureText,
  isUnderWay,
  outcomeText,
  pending,
  reviewReasons,
  runsOf,
  total,
} from "./bulkPlanModel";

// What came out of a bulk plan (SPECS §24, DESIGN §5.13): what needs a look first, what is fine last.

const POLL_MS = 60_000;

function Loading({ what }: { what: string }) {
  return (
    <div aria-busy="true">
      <span role="status" className="sr-only">
        Loading {what}…
      </span>
      <Skeleton className="h-40" />
    </div>
  );
}

export function BulkPlanPage() {
  const { bulkPlanId = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { list: spaces } = useSpaces();
  const key = ["bulk-plan", bulkPlanId];
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: key,
    queryFn: () => bulkPlans.get(bulkPlanId),
    // The signals keep it fresh; the poll covers the time the socket is down.
    refetchInterval: (q) => (q.state.data && isUnderWay(q.state.data) ? POLL_MS : false),
  });
  useLiveSignals([`bulk_plan:${bulkPlanId}`], (s) => {
    if (s.kind === "run_event") refreshSoon(qc, key);
  });
  useEntitySpace(data?.space_id);
  const cancel = useMutation({
    mutationFn: () => bulkPlans.cancel(bulkPlanId),
    onSuccess: (b) => qc.setQueryData(key, b),
  });
  const again = useMutation({
    mutationFn: (envIds: string[]) => bulkPlans.create(data!.space_id, envIds),
    onSuccess: (b) => navigate(`/bulk-plans/${b.id}`),
  });
  const plan = useMutation({
    mutationFn: (envId: string) => runsApi.trigger(envId),
    onSuccess: (r) => navigate(`/runs/${r.id}`),
  });

  if (isLoading) return <Loading what="the bulk plan" />;
  if (error && !data && !(error instanceof ApiError && [403, 404].includes(error.status)))
    return <QueryError error={error} title="This bulk plan could not be loaded" onRetry={() => refetch()} />;
  if (!data)
    return (
      <EmptyState title="Bulk plan not found.">It may have been removed, or you cannot see it.</EmptyState>
    );

  const { counts } = data;
  const space = spaces.find((s) => s.id === data.space_id);
  const canWrite = !!space && space.my_role !== "reader";
  const all = total(counts);
  const review = runsOf(data.runs, "review");
  const failed = runsOf(data.runs, "failed");
  const underWay = isUnderWay(data);
  const allUnchanged = all > 0 && counts.unchanged === all;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>Bulk plan</span>
            {underWay ? (
              <Badge tone="running" glyph="▸">
                In progress
              </Badge>
            ) : (
              <Badge tone="finished" glyph="✓">
                Done
              </Badge>
            )}
          </span>
        }
        meta={
          <>
            <span className="tabular-nums">
              {all - pending(counts)} of {environmentsText(all)} done
            </span>
            <span>· by {data.created_by.email}</span>
            <span>
              · <RelativeTime value={data.created_at} />
            </span>
            {space && (
              <span>
                ·{" "}
                <Link className="link" to={`/s/${encodeURIComponent(space.name)}/bulk-plans`}>
                  all bulk plans
                </Link>
              </span>
            )}
          </>
        }
        actions={
          canWrite && (
            <>
              {counts.waiting > 0 && (
                <ConfirmPopover
                  trigger={<Button variant="ghost">Cancel the rest</Button>}
                  question={`Cancel the ${counts.waiting === 1 ? "plan" : `${counts.waiting} plans`} not started yet? Those in progress finish on their own.`}
                  confirmLabel="Cancel the rest"
                  onConfirm={() => cancel.mutate()}
                />
              )}
              {failed.length > 0 && (
                <Button
                  loading={again.isPending}
                  onClick={() => again.mutate(failed.map((r) => r.environment_id))}
                >
                  {failed.length === 1
                    ? "Plan the failed one again"
                    : `Plan the ${failed.length} failed again`}
                </Button>
              )}
            </>
          )
        }
      />
      {error && (
        <QueryError
          error={error}
          title="This bulk plan could not be refreshed: what follows may be out of date."
          onRetry={() => refetch()}
        />
      )}
      {cancel.error && <ProblemBanner error={cancel.error} title="The rest was not canceled" />}
      {again.error && <ProblemBanner error={again.error} title="The bulk plan was not started" />}
      {plan.error && <ProblemBanner error={plan.error} title="The plan was not started" />}

      {allUnchanged && (
        <EmptyState
          title={`Nothing to change in ${all === 1 ? "this environment" : `all ${all} environments`}.`}
        >
          What is deployed matches the code at the head of each branch.
        </EmptyState>
      )}

      {review.length > 0 && (
        <Group id="review" title="To review" count={review.length}>
          <RunTable
            caption="Plans to review"
            runs={review}
            result={(r) => <ReviewResult r={r} />}
            action={
              canWrite
                ? (r) => (
                    <PlanToApply
                      r={r}
                      busy={plan.isPending && plan.variables === r.environment_id}
                      onPlan={() => plan.mutate(r.environment_id)}
                    />
                  )
                : undefined
            }
          />
        </Group>
      )}
      {failed.length > 0 && (
        <Group id="failed" title="Failed" count={failed.length}>
          <RunTable
            caption="Failed plans"
            runs={failed}
            tab="logs"
            result={(r) => (
              <span>
                <span aria-hidden>✕ </span>
                {failureText(r)}
              </span>
            )}
          />
        </Group>
      )}
      {underWay && <UnderWay runs={runsOf(data.runs, "running", "waiting")} />}
      {counts.unchanged > 0 && (
        <Folded title="Unchanged" count={counts.unchanged}>
          <RunTable
            caption="Environments with nothing to change"
            runs={runsOf(data.runs, "unchanged")}
            result={() => "No changes"}
          />
        </Folded>
      )}
      {counts.canceled > 0 && (
        <Folded title="Canceled" count={counts.canceled}>
          <RunTable
            caption="Canceled plans"
            runs={runsOf(data.runs, "canceled")}
            result={() => "Not planned"}
          />
        </Folded>
      )}
    </div>
  );
}

function Group({
  id,
  title,
  count,
  children,
}: {
  id: string;
  title: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="text-section font-semibold">
        {title} <span className="font-normal text-muted tabular-nums">{count}</span>
      </h2>
      {children}
    </section>
  );
}

function Folded({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <details className="flex flex-col gap-2">
      <summary className="cursor-pointer text-section font-semibold max-md:min-h-11">
        {title} <span className="font-normal text-muted tabular-nums">{count}</span>
      </summary>
      <div className="pt-2">{children}</div>
    </details>
  );
}

function RunTable({
  caption,
  runs,
  result,
  action,
  tab = "plan",
}: {
  caption: string;
  runs: BulkPlanRun[];
  result: (r: BulkPlanRun) => ReactNode;
  action?: (r: BulkPlanRun) => ReactNode;
  tab?: "plan" | "logs";
}) {
  return (
    // The box scrolls, not the page; the browser makes it reachable from the keyboard.
    <div className="overflow-x-auto">
      <Table className="max-w-[960px]">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <Th>Environment</Th>
            <Th className="max-sm:hidden">Tier</Th>
            <Th>Result</Th>
            {action && (
              <Th>
                <span className="sr-only">Actions</span>
              </Th>
            )}
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.run_id} className="hover:bg-raised/50">
              <Td>
                <Link className="cell-link" to={`/runs/${r.run_id}?tab=${tab}`}>
                  {r.stack_name} / {r.env_name}
                </Link>
              </Td>
              <Td className="text-muted max-sm:hidden">{r.tier}</Td>
              <Td>{result(r)}</Td>
              {action && <Td className="text-right">{action(r)}</Td>}
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

function ReviewResult({ r }: { r: BulkPlanRun }) {
  const reasons = reviewReasons(r);
  return (
    <span className="flex flex-col gap-0.5">
      {r.has_changes ? (
        <span className="font-data whitespace-nowrap">{summaryText(r)}</span>
      ) : (
        <span>No changes, to be checked</span>
      )}
      {reasons.map((t) => (
        <span key={t} className="text-[13px] text-muted">
          {t}
        </span>
      ))}
    </span>
  );
}

/** A normal run on the environment. Where it would apply by itself, it says so and asks. */
function PlanToApply({ r, busy, onPlan }: { r: BulkPlanRun; busy: boolean; onPlan: () => void }) {
  if (!r.has_changes) return null;
  const label = (
    <>
      Plan to apply <span className="sr-only">{`${r.stack_name} / ${r.env_name}`}</span>
    </>
  );
  if (!r.autodeploy)
    return (
      <Button size="sm" loading={busy} onClick={onPlan}>
        {label}
      </Button>
    );
  return (
    <ConfirmPopover
      trigger={
        <Button size="sm" loading={busy}>
          {label}
        </Button>
      }
      question={`${r.stack_name} / ${r.env_name} has autodeploy on: the new plan applies by itself, without a confirmation. Plan it?`}
      confirmLabel="Plan and apply"
      onConfirm={onPlan}
    />
  );
}

function UnderWay({ runs }: { runs: BulkPlanRun[] }) {
  // The queue knows why each run waits (SPECS §12).
  const { rows, onlineWorkers } = useQueueRows();
  const byRun = new Map(rows.map((row) => [row.entry.run_id, row]));
  const text = (r: BulkPlanRun) => {
    if (r.outcome === "running") return "Planning";
    const row = byRun.get(r.run_id);
    return row ? `Waiting: ${blockerOf(row, rows, onlineWorkers).text}` : "Waiting";
  };
  return (
    <Group id="under-way" title="In progress" count={runs.length}>
      <RunTable caption="Plans in progress" runs={runs} tab="logs" result={text} />
    </Group>
  );
}

export function BulkPlansPage() {
  const { current: space } = useSpaces();
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ["bulk-plans", space?.id],
    queryFn: () => bulkPlans.list(space!.id),
    enabled: !!space,
  });
  if (!space || isLoading) return <Loading what="the bulk plans" />;
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Bulk plans" meta={<span>The latest in {space.name}</span>} />
      {error && (
        <QueryError
          error={error}
          title={data ? "The list below may be out of date" : "The bulk plans could not be loaded"}
          onRetry={() => refetch()}
        />
      )}
      {data &&
        (data.length === 0 ? (
          <EmptyState title="No bulk plan yet.">
            Filter the{" "}
            <Link className="link" to={`/s/${encodeURIComponent(space.name)}`}>
              overview
            </Link>
            , then use “Plan these environments” to see what would change in all of them, without applying
            anything.
          </EmptyState>
        ) : (
          <ul className="flex max-w-[960px] flex-col divide-y divide-line border-y border-line">
            {data.map((b) => (
              <li key={b.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 py-3">
                <Link className="cell-link" to={`/bulk-plans/${b.id}`}>
                  {environmentsText(total(b.counts))}
                </Link>
                <span className="text-[14px] text-muted tabular-nums">
                  {[isUnderWay(b) && `${pending(b.counts)} in progress`, outcomeText(b.counts)]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <span className="ml-auto text-[13px] text-muted">
                  {b.created_by.email} · <RelativeTime value={b.created_at} />
                </span>
              </li>
            ))}
          </ul>
        ))}
    </div>
  );
}
