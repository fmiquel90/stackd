import { useState } from "react";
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

// The in-app inbox (SPECS §17, DESIGN §5.10): each item says what and where ("Run failed ·
// demo-dns/dev · 6m") and opens the run — at its first error for a failure. Opening marks all read;
// the unread badge is neutral (amber is reserved for the decisions themselves, violet for focus).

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

export function NotificationBell({ userId }: { userId: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  // Items unread when the popover opened keep their "new" mark while it stays open.
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  useEntityStream(`user:${userId}`, [["notifications"]]);
  const { data } = useQuery({ queryKey: ["notifications"], queryFn: inbox.list });
  const items = data ?? [];
  const unread = items.filter((n) => !n.read).length;

  // Where: the run's environment, resolved only while the list is shown.
  const runQueries = useQueries({
    queries: items.map((n) => ({
      queryKey: ["run", n.run_id],
      queryFn: () => runs.get(n.run_id!),
      enabled: open && !!n.run_id,
      staleTime: 60_000,
    })),
  });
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
  const markRead = useMutation({ mutationFn: () => inbox.markRead(), onSuccess: invalidate });
  const remove = useMutation({ mutationFn: (id: string) => inbox.remove(id), onSuccess: invalidate });
  const clearRead = useMutation({ mutationFn: () => inbox.clearRead(), onSuccess: invalidate });

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      setFresh(new Set(items.filter((n) => !n.read).map((n) => n.id)));
      if (unread > 0) markRead.mutate();
    }
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Notifications${unread ? `, ${unread} unread` : ""}`}
          className="relative flex size-8 items-center justify-center rounded-base text-muted hover:bg-raised hover:text-primary"
        >
          <Bell size={17} strokeWidth={1.5} aria-hidden />
          {unread > 0 && (
            <span
              aria-hidden
              className="absolute -top-1 -right-1 inline-flex h-4 min-w-4 items-center justify-center rounded-badge bg-primary px-1 text-[11px] leading-none font-semibold tabular-nums text-onfill"
            >
              {unread > 9 ? "9+" : unread}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Notifications"
        className="flex w-[380px] max-w-[calc(100vw-32px)] flex-col gap-1 p-2"
      >
        <div className="flex min-h-9 items-center justify-between gap-2 px-2">
          <h2 className="text-section font-semibold">Notifications</h2>
          {items.some((n) => n.read && !fresh.has(n.id)) && (
            <Button
              size="sm"
              variant="ghost"
              loading={clearRead.isPending}
              onClick={() => clearRead.mutate()}
            >
              Clear read
            </Button>
          )}
        </div>
        {items.length === 0 ? (
          <p className="px-2 py-6 text-center text-[14px] text-muted">Nothing yet.</p>
        ) : (
          <ul className="flex max-h-[400px] flex-col gap-0.5 overflow-auto">
            {items.map((n, i) => {
              const href = hrefOf(n);
              const where = whereOf(n, runQueries[i]?.data);
              const isNew = fresh.has(n.id);
              const body = (
                <>
                  <span className={cn("text-[14px]", isNew && "font-medium")}>
                    {isNew && <span className="sr-only">New: </span>}
                    {WHAT[n.kind]}
                    {n.kind === "mention" && typeof n.context?.by === "string" && ` by ${n.context.by}`}
                  </span>
                  <span className="text-[13px] text-muted tabular-nums">
                    {[where, relative(n.created_at)].filter(Boolean).join(" · ")}
                  </span>
                </>
              );
              return (
                <li key={n.id} className="flex items-start gap-1 rounded-base">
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
                      onClick={() => setOpen(false)}
                      className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-base px-2 py-2 hover:bg-raised"
                    >
                      {body}
                    </Link>
                  ) : (
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5 px-2 py-2">{body}</div>
                  )}
                  <button
                    type="button"
                    aria-label={`Dismiss: ${WHAT[n.kind]}${where ? ` on ${where}` : ""}`}
                    title="Dismiss"
                    className="mt-1 shrink-0 rounded-base p-1.5 text-muted hover:bg-raised hover:text-primary"
                    onClick={() => remove.mutate(n.id)}
                  >
                    <X size={13} strokeWidth={1.75} aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}
