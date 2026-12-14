import { Fragment, useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Bell, X } from "lucide-react";
import { inbox, runs, stacks } from "@/api/resources";
import { useEntityStream } from "@/api/stream";
import type { Run, UserNotification } from "@/api/types";
import { relative } from "@/lib/time";
import { Button } from "@/ui/Button";
import { cn } from "@/ui/cn";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/overlays";
import { StateBadge } from "@/identity/StateBadge";
import { outcomeOf } from "@/lib/runOutcome";
import { bellItems, unreadCount, type BellGroup, type BellItem } from "./notificationModel";

// The in-app inbox (SPECS §17, DESIGN §5.10): each item says what and where ("Run failed ·
// demo-dns/dev · 6m") with its run's current state, and opens the run — at its first error for a
// failure. Opening the bell marks nothing: an item is read when it is opened, or with "Mark all
// read". A decision already taken leaves "awaiting your decision" for "Earlier", with its outcome,
// and is not counted unread. The unread badge is neutral (amber is reserved for the decisions
// themselves, violet for focus).

const WHAT: Record<UserNotification["kind"], string> = {
  approval_request: "Awaiting your decision",
  run_finished: "Run finished",
  run_failed: "Run failed",
  comment_reply: "Reply to your thread",
  mention: "You were mentioned",
  drift_detected: "Drift detected",
  out_of_band_change: "State changed outside Stackd",
  rollout_paused: "Rollout waiting for someone",
  rollout_succeeded: "Rollout done",
  rollout_failed: "Rollout failed",
  rollout_upstream_changed: "Upstream applied under a rollout",
};

function hrefOf(n: UserNotification): string | null {
  if (n.kind.startsWith("rollout_") && n.context?.rollout_id)
    return `/rollouts/${String(n.context.rollout_id)}`;
  if (!n.run_id) return null;
  if (n.kind === "run_failed") return `/runs/${n.run_id}?tab=logs`;
  if (n.kind === "comment_reply" || n.kind === "mention") return `/runs/${n.run_id}?tab=discussion`;
  return `/runs/${n.run_id}`;
}

const GROUP_TITLE: Record<BellGroup, string> = {
  decisions: "Waiting for you",
  new: "New",
  earlier: "Earlier",
};

export function NotificationBell({ userId }: { userId: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  useEntityStream(`user:${userId}`, [["notifications"]]);
  const { data, isError, refetch } = useQuery({ queryKey: ["notifications"], queryFn: inbox.list });
  const items = data ?? [];

  // The run of each item: while the list is shown, and always for an unread decision request whose
  // state the API does not send — the badge must not count a decision already taken.
  const runQueries = useQueries({
    queries: items.map((n) => ({
      queryKey: ["run", n.run_id],
      queryFn: () => runs.get(n.run_id!),
      enabled:
        !!n.run_id &&
        (open || (n.kind === "approval_request" && !n.read && n.run_state === undefined && !n.resolved)),
      staleTime: 60_000,
    })),
  });
  const runById = new Map<string, Run>();
  runQueries.forEach((q) => q.data && runById.set(q.data.id, q.data));
  const runOf = (n: UserNotification) => (n.run_id ? runById.get(n.run_id) : undefined);
  const lines = bellItems(items, runOf);
  const unread = unreadCount(items, runOf);

  const stackList = useQuery({ queryKey: ["stacks"], queryFn: stacks.list, enabled: open });
  const envQueries = useQueries({
    queries: (open ? (stackList.data ?? []) : []).map((s) => ({
      queryKey: ["environments", s.id],
      queryFn: () => stacks.environments(s.id),
    })),
  });
  const envs = envQueries.flatMap((q) => q.data ?? []);
  const whereOf = (n: UserNotification, run: Run | undefined): string | null => {
    const envId =
      (typeof n.context?.environment_id === "string" && n.context.environment_id) || run?.environment_id;
    const env = envId ? envs.find((e) => e.id === envId) : undefined;
    const stack = env && stackList.data?.find((s) => s.id === env.stack_id);
    if (env && stack) return `${stack.name}/${env.name}`;
    if (typeof n.context?.name === "string" && n.kind.startsWith("rollout_")) return n.context.name;
    return typeof n.context?.environment === "string" ? n.context.environment : null;
  };

  const invalidate = () => qc.invalidateQueries({ queryKey: ["notifications"] });
  const markRead = useMutation({
    mutationFn: (ids?: string[]) => inbox.markRead(ids),
    onSuccess: invalidate,
  });
  const remove = useMutation({
    mutationFn: (ids: string[]) => Promise.all(ids.map((id) => inbox.remove(id))),
    onSettled: invalidate,
  });
  const clearRead = useMutation({ mutationFn: () => inbox.clearRead(), onSuccess: invalidate });

  const openItem = (line: BellItem) => {
    const ids = line.all.filter((n) => !n.read).map((n) => n.id);
    if (ids.length) markRead.mutate(ids);
    setOpen(false);
  };

  const anyRead = items.some((n) => n.read);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Notifications${unread ? `, ${unread} unread` : ""}`}
          className="relative flex size-8 items-center justify-center rounded-base text-muted hover:bg-raised hover:text-primary max-md:size-11"
        >
          <Bell size={17} strokeWidth={1.5} aria-hidden />
          {unread > 0 && (
            <span
              aria-hidden
              className="absolute -top-1 -right-1 inline-flex h-4 min-w-4 items-center justify-center rounded-badge bg-primary px-1 text-[11px] leading-none font-semibold tabular-nums text-onfill max-md:top-0.5 max-md:right-0.5"
            >
              {unread > 9 ? "9+" : unread}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Notifications"
        className="flex w-[400px] max-w-[calc(100vw-32px)] flex-col gap-1 p-2"
      >
        <div className="flex min-h-9 items-center justify-between gap-2 px-2">
          <h2 className="text-section font-semibold">Notifications</h2>
          <span className="flex gap-1">
            {unread > 0 && (
              <Button
                size="sm"
                variant="ghost"
                loading={markRead.isPending && markRead.variables === undefined}
                onClick={() => markRead.mutate(undefined)}
              >
                Mark all read
              </Button>
            )}
            {anyRead && (
              <Button
                size="sm"
                variant="ghost"
                loading={clearRead.isPending}
                onClick={() => clearRead.mutate()}
              >
                Clear read
              </Button>
            )}
          </span>
        </div>
        {isError && !data ? (
          <div className="flex flex-col items-start gap-2 px-2 py-4 text-[14px]">
            <p>Your notifications could not be loaded.</p>
            <Button size="sm" variant="secondary" onClick={() => refetch()}>
              Retry
            </Button>
          </div>
        ) : lines.length === 0 ? (
          <p className="px-2 py-6 text-center text-[14px] text-muted">Nothing yet.</p>
        ) : (
          <ul className="flex max-h-[420px] flex-col gap-0.5 overflow-auto">
            {lines.map((line, i) => {
              const n = line.head;
              const href = hrefOf(n);
              const run = runOf(n);
              const where = whereOf(n, run);
              const isNew = line.unread;
              const outcome = run ? outcomeOf(run) : null;
              const muted = line.group === "earlier";
              const folded = line.all.length - 1;
              const title = line.resolved ? "Was awaiting your decision" : WHAT[n.kind];
              const body = (
                <>
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={cn("text-[14px]", isNew && "font-medium", muted && "text-muted")}>
                      {isNew && <span className="sr-only">New: </span>}
                      {title}
                      {n.kind === "mention" && typeof n.context?.by === "string" && ` by ${n.context.by}`}
                    </span>
                    {line.runState && (
                      <StateBadge
                        state={line.runState}
                        outcome={outcome}
                        compact
                        decision={line.runState === "unconfirmed" && !line.resolved ? "needsYou" : undefined}
                      />
                    )}
                  </span>
                  <span className="text-[13px] text-muted tabular-nums">
                    {[where, relative(n.created_at)].filter(Boolean).join(" · ")}
                  </span>
                  {folded > 0 && (
                    <span className="text-[13px] text-muted">
                      and {folded} more about this run (
                      {[...new Set(line.all.slice(1).map((x) => WHAT[x.kind].toLowerCase()))].join(", ")})
                    </span>
                  )}
                </>
              );
              const label = `${title}${where ? ` on ${where}` : ""}`;
              return (
                <Fragment key={n.id}>
                  {(i === 0 || lines[i - 1].group !== line.group) && (
                    <li aria-hidden className="eyebrow px-3 pt-2 pb-0.5 text-muted">
                      {GROUP_TITLE[line.group]}
                    </li>
                  )}
                  <li className="flex items-start gap-1 rounded-base">
                    <span className="sr-only">{GROUP_TITLE[line.group]}: </span>
                    <span
                      aria-hidden
                      className={cn(
                        "mt-3.5 ml-1 size-1.5 shrink-0 rounded-full",
                        isNew ? "bg-ring" : "bg-transparent",
                      )}
                    />
                    {href ? (
                      <Link
                        to={href}
                        onClick={() => openItem(line)}
                        className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-base px-2 py-2 hover:bg-raised"
                      >
                        {body}
                      </Link>
                    ) : (
                      <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5 px-2 py-2">
                        {body}
                        {isNew && (
                          <button
                            type="button"
                            className="link text-[13px]"
                            onClick={() => markRead.mutate(line.all.map((x) => x.id))}
                          >
                            Mark read
                          </button>
                        )}
                      </div>
                    )}
                    <button
                      type="button"
                      aria-label={`Dismiss: ${label}`}
                      title="Dismiss"
                      className="mt-1 shrink-0 rounded-base p-1.5 text-muted hover:bg-raised hover:text-primary"
                      onClick={() => remove.mutate(line.all.map((x) => x.id))}
                    >
                      <X size={13} strokeWidth={1.75} aria-hidden />
                    </button>
                  </li>
                </Fragment>
              );
            })}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}
