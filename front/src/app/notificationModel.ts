import type { Run, RunState, UserNotification } from "@/api/types";

// The bell's reading of the inbox (SPECS §17, DESIGN §5.10). A decision request is only "awaiting
// your decision" while its run still waits for one: once the run is confirmed, discarded, applied or
// failed, the item moves to "Earlier" with its outcome, and no longer counts as unread. Several
// items about the same run are shown as one line (the newest), the others folded under it.

export type BellGroup = "decisions" | "new" | "earlier";

export interface BellItem {
  /** The newest notification of the line. */
  head: UserNotification;
  /** Every notification folded into this line (head included), newest first. */
  all: UserNotification[];
  group: BellGroup;
  /** The run's state as last known (the run itself when loaded, else the API's `run_state`). */
  runState: RunState | null;
  /** A decision request whose run no longer waits for a decision. */
  resolved: boolean;
  unread: boolean;
}

const KNOWN_STATES: RunState[] = [
  "queued",
  "preparing",
  "planning",
  "checking",
  "unconfirmed",
  "confirmed",
  "applying",
  "running",
  "finished",
  "failed",
  "discarded",
  "canceled",
];

function asState(v: unknown): RunState | null {
  return typeof v === "string" && (KNOWN_STATES as string[]).includes(v) ? (v as RunState) : null;
}

/** The current state of a notification's run: the loaded run wins (fresher), then the API's field. */
export function runStateOf(n: UserNotification, run: Run | undefined): RunState | null {
  return asState(run?.state) ?? asState(n.run_state);
}

/** True for a decision request whose run has left `unconfirmed` (or that the API marks resolved). */
export function isResolved(n: UserNotification, state: RunState | null): boolean {
  if (n.kind !== "approval_request") return false;
  if (n.resolved === true) return true;
  return state !== null && state !== "unconfirmed";
}

/**
 * Lines of the bell, in display order: open decisions, then new items, then earlier ones (read,
 * or decisions already taken). Items of the same run within a group fold into one line.
 */
export function bellItems(
  items: UserNotification[],
  runOf: (n: UserNotification) => Run | undefined,
): BellItem[] {
  const lines: BellItem[] = [];
  const byKey = new Map<string, BellItem>();
  const sorted = [...items].sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const n of sorted) {
    const runState = runStateOf(n, runOf(n));
    const resolved = isResolved(n, runState);
    const unread = !n.read && !resolved;
    const group: BellGroup =
      n.kind === "approval_request" && !resolved ? "decisions" : unread ? "new" : "earlier";
    const key = n.run_id ? `${group}:${n.run_id}` : `${group}:${n.id}`;
    const line = byKey.get(key);
    if (line) {
      line.all.push(n);
      line.unread ||= unread;
      continue;
    }
    const item: BellItem = { head: n, all: [n], group, runState, resolved, unread };
    byKey.set(key, item);
    lines.push(item);
  }
  const order: Record<BellGroup, number> = { decisions: 0, new: 1, earlier: 2 };
  return lines.sort((a, b) => order[a.group] - order[b.group]);
}

/** The bell badge: unread items that still matter — a decision already taken is not "unread". */
export function unreadCount(
  items: UserNotification[],
  runOf: (n: UserNotification) => Run | undefined,
): number {
  return items.filter((n) => !n.read && !isResolved(n, runStateOf(n, runOf(n)))).length;
}
