import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { ApiError } from "@/api/client";
import { rollouts, type Rollout } from "@/api/resources";
import { useEntityStream } from "@/api/stream";
import { useEntitySpace, useSpaces } from "@/app/SpaceContext";
import { Button } from "@/ui/Button";
import { ConfirmPopover } from "@/ui/ConfirmPopover";
import { TypeNameDialog } from "@/ui/TypeNameDialog";
import { Badge, Banner, EmptyState, PageHeader, Pill, RelativeTime, Skeleton } from "@/ui/primitives";
import { ProblemBanner, QueryError } from "@/ui/ProblemBanner";
import { PAUSE_REASON, ROLLOUT_STATE, byLevel, memberLook, progress, summaryText } from "./rolloutModel";

// A rollout (SPECS §21, DESIGN §5.11): the members level by level, why each one waits, and the one
// decision the page exists for — the approval.

/** Loading, announced (DESIGN §7): a skeleton alone says nothing to a screen reader. */
function Loading({ what, className }: { what: string; className?: string }) {
  return (
    <div aria-busy="true">
      <span role="status" className="sr-only">
        Loading {what}…
      </span>
      <Skeleton className={className} />
    </div>
  );
}

/** "24 hours", "7 days", "90 minutes". */
export function ttlText(seconds: number): string {
  if (seconds % 86400 === 0 && seconds >= 86400 * 2) return `${seconds / 86400} days`;
  if (seconds % 3600 === 0) return seconds === 3600 ? "1 hour" : `${seconds / 3600} hours`;
  return `${Math.round(seconds / 60)} minutes`;
}

function ApproveDialog({ r, onDone }: { r: Rollout; onDone: () => void }) {
  const tiers = [...new Set(r.members.map((m) => m.tier))].join(", ");
  return (
    <TypeNameDialog
      trigger={
        <Button variant="decision">{r.state === "awaiting_approval" ? "Approve…" : "Approve again…"}</Button>
      }
      title={`Approve the rollout of ${r.name}?`}
      consequence={
        <div className="flex flex-col gap-2">
          <p>
            For {ttlText(r.approval_ttl_seconds)}, every plan of these environments that{" "}
            <strong>only creates</strong> resources, in an environment never applied before, is applied
            without asking again — on the commit the first plan of each stack fixes. Any plan that changes,
            destroys, imports or forgets something, consumes a mock or raises a warning, and any environment
            that already has infrastructure, stops for a human confirmation.
          </p>
          <ul className="flex list-disc flex-col gap-0.5 pl-5 text-[14px]">
            {r.members.map((m) => (
              <li key={m.environment_id}>
                <span className="font-medium">
                  {m.stack_name} / {m.env_name}
                </span>
                <span className="text-muted">
                  {" "}
                  · {m.tier}
                  {m.protected ? " · protected" : ""}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-[13px] text-muted">
            Tiers: {tiers}. Your approval is recorded as the confirmer.
          </p>
        </div>
      }
      name={r.name}
      confirmLabel="Approve the rollout"
      variant="decision"
      onConfirm={() => rollouts.approve(r.id).then(onDone)}
    />
  );
}

export function RolloutPage() {
  const { rolloutId = "" } = useParams();
  const qc = useQueryClient();
  const { list: spaces } = useSpaces();
  const key = ["rollout", rolloutId];
  useEntityStream(`rollout:${rolloutId}`, [key]);
  const {
    data: r,
    error,
    isLoading,
    refetch,
  } = useQuery({ queryKey: key, queryFn: () => rollouts.get(rolloutId) });
  useEntitySpace(r?.space_id);
  const invalidate = () => qc.invalidateQueries({ queryKey: key });
  const retry = useMutation({ mutationFn: () => rollouts.retry(rolloutId), onSuccess: invalidate });
  const cancel = useMutation({ mutationFn: () => rollouts.cancel(rolloutId), onSuccess: invalidate });

  if (isLoading) return <Loading what="the rollout" className="h-40" />;
  // Only a 404 (or a 403: not visible to you) is "not found"; any other failure is an error to retry.
  if (error && !r && !(error instanceof ApiError && [403, 404].includes(error.status)))
    return <QueryError error={error} title="This rollout could not be loaded" onRetry={() => refetch()} />;
  if (!r)
    return (
      <EmptyState title="Rollout not found.">It may have been removed, or you cannot see it.</EmptyState>
    );

  const space = spaces.find((s) => s.id === r.space_id);
  const envHref = (stack: string, env: string) =>
    space
      ? `/s/${encodeURIComponent(space.name)}/stacks/${encodeURIComponent(stack)}/envs/${encodeURIComponent(env)}`
      : "#";
  const state = ROLLOUT_STATE[r.state];
  const over = r.state === "succeeded" || r.state === "failed" || r.state === "canceled";
  const needsApproval = r.approvable;

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>Rollout {r.name}</span>
            <Badge tone={state.tone} glyph={state.glyph} solid={needsApproval}>
              {state.label}
            </Badge>
          </span>
        }
        meta={
          <>
            <span className="tabular-nums">{progress(r)}</span>
            <span>· created by {r.created_by.email}</span>
            <span>
              · <RelativeTime value={r.created_at} />
            </span>
            {r.approved_by && (
              <span>
                · approved by {r.approved_by.email}
                {r.approval_expires_at && !over && (
                  <>
                    {" "}
                    · approval expires <RelativeTime value={r.approval_expires_at} />
                  </>
                )}
              </span>
            )}
          </>
        }
        actions={
          <>
            {r.state === "failed" && (
              <Button loading={retry.isPending} onClick={() => retry.mutate()}>
                Retry the failed environments
              </Button>
            )}
            {!over && (
              <ConfirmPopover
                trigger={<Button variant="ghost">Cancel rollout</Button>}
                question="Cancel this rollout? Queued and unconfirmed runs are canceled; a run in progress finishes on its own."
                confirmLabel="Cancel the rollout"
                onConfirm={() => cancel.mutate()}
              />
            )}
            {needsApproval && r.can_approve.allowed && <ApproveDialog r={r} onDone={invalidate} />}
          </>
        }
      />

      {r.state === "paused" && r.pause_reason && (
        <Banner tone="decision" title="Paused">
          {PAUSE_REASON[r.pause_reason]}
        </Banner>
      )}
      {r.state === "awaiting_approval" && (
        <Banner tone="decision" title="Awaiting approval">
          Nothing runs before an approver approves it. Below: the order the environments will go in.
        </Banner>
      )}

      {needsApproval && !r.can_approve.allowed && (
        <p className="text-[14px] text-muted">You can&apos;t approve it: {r.can_approve.reason}</p>
      )}
      {error && (
        <QueryError
          error={error}
          title="This rollout could not be refreshed: what follows may be out of date."
          onRetry={() => refetch()}
        />
      )}
      {retry.error && <ProblemBanner error={retry.error} title="The retry was refused" />}
      {cancel.error && <ProblemBanner error={cancel.error} title="The rollout was not canceled" />}

      <ol className="flex flex-wrap gap-x-6 gap-y-6 pt-2" aria-label="Environments by level">
        {byLevel(r.members).map((level, i) => (
          <li key={i} className="flex min-w-[260px] flex-1 flex-col gap-2">
            <h2 className="flex items-baseline gap-2 text-section font-semibold">
              Level {i}
              {i === 0 && (
                <span className="text-[13px] font-normal text-muted">No upstream in the rollout</span>
              )}
            </h2>
            <ul className="flex flex-col gap-2">
              {level.map((m) => {
                const st = memberLook(m, r.state);
                const sum = summaryText(m);
                return (
                  <li
                    key={m.environment_id}
                    className="flex flex-col gap-1.5 rounded-base border border-line bg-surface px-4 py-3"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Link className="cell-link" to={envHref(m.stack_name, m.env_name)}>
                        {m.stack_name} / {m.env_name}
                      </Link>
                      <Pill>{m.tier}</Pill>
                      {m.protected && <Pill>Protected</Pill>}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                      <Badge tone={st.tone} glyph={st.glyph}>
                        {st.label}
                      </Badge>
                      {sum && <span className="font-data">{sum}</span>}
                      {m.run_id && (
                        <Link className="cell-link text-muted hover:text-primary" to={`/runs/${m.run_id}`}>
                          View run
                        </Link>
                      )}
                    </div>
                    {m.waiting_reason && <p className="text-[13px]">Why it waits: {m.waiting_reason}</p>}
                    {m.auto_confirmed && (
                      <p className="text-[13px] text-muted">Confirmed under the rollout approval.</p>
                    )}
                    {m.expected_mocks.length > 0 && m.status === "pending" && (
                      <p className="text-[13px] text-muted">
                        Will plan on a mock ({m.expected_mocks.join(", ")}): it will stop for a human.
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function RolloutsPage() {
  const { current: space } = useSpaces();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["rollouts", space?.id],
    queryFn: () => rollouts.list(space!.id),
    enabled: !!space,
  });
  if (!space || isLoading) return <Loading what="the rollouts" className="h-40" />;
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Rollouts" meta={<span>In {space.name}</span>} />
      {error && (
        <QueryError
          error={error}
          title={data ? "The list below may be out of date" : "The rollouts could not be loaded"}
          onRetry={() => refetch()}
        />
      )}
      {!data ? null : !data.length ? (
        <div className="max-w-[960px]">
          <EmptyState title="No rollout yet.">
            A rollout applies one environment across every stack of the space, upstream first. Start one from
            an environment&apos;s page — its menu has “Roll out every … environment” — or right after creating
            environments with “New environment from…” (the overview&apos;s or an environment&apos;s menu).
          </EmptyState>
        </div>
      ) : (
        <ul className="flex max-w-[960px] flex-col divide-y divide-line border-y border-line">
          {data.map((r) => {
            const st = ROLLOUT_STATE[r.state];
            return (
              <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 py-3">
                <Link className="cell-link min-w-[160px]" to={`/rollouts/${r.id}`}>
                  {r.name}
                </Link>
                <Badge tone={st.tone} glyph={st.glyph}>
                  {st.label}
                </Badge>
                <span className="text-[13px] text-muted tabular-nums">
                  {r.done} / {r.members} done
                </span>
                <span className="ml-auto text-[13px] text-muted">
                  <RelativeTime value={r.created_at} />
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
