import { describe, expect, it } from "vitest";
import type { Run, UserNotification } from "@/api/types";
import { bellItems, isResolved, runStateOf, unreadCount } from "./notificationModel";

const n = (over: Partial<UserNotification> & { id: string }): UserNotification => ({
  kind: "approval_request",
  run_id: null,
  comment_id: null,
  context: null,
  read: false,
  created_at: "2026-12-01T10:00:00Z",
  ...over,
});
const run = (id: string, state: string) => ({ id, state }) as unknown as Run;

describe("bell model", () => {
  it("prefers the loaded run's state, then the API's run_state, ignoring unknown values", () => {
    expect(runStateOf(n({ id: "a", run_state: "unconfirmed" }), run("r", "finished"))).toBe("finished");
    expect(runStateOf(n({ id: "a", run_state: "discarded" }), undefined)).toBe("discarded");
    expect(runStateOf(n({ id: "a", run_state: "weird" }), undefined)).toBeNull();
  });

  it("treats a decision request as resolved once its run left unconfirmed", () => {
    expect(isResolved(n({ id: "a" }), "unconfirmed")).toBe(false);
    expect(isResolved(n({ id: "a" }), null)).toBe(false);
    expect(isResolved(n({ id: "a" }), "applying")).toBe(true);
    expect(isResolved(n({ id: "a", resolved: true }), null)).toBe(true);
    expect(isResolved(n({ id: "a", kind: "run_finished" }), "finished")).toBe(false);
  });

  it("orders open decisions first, moves taken ones to Earlier and folds items of one run", () => {
    const items = [
      n({ id: "old", run_id: "r1", created_at: "2026-12-01T09:00:00Z" }),
      n({ id: "new", run_id: "r1", created_at: "2026-12-01T11:00:00Z" }),
      n({ id: "done", run_id: "r2", created_at: "2026-12-01T12:00:00Z" }),
      n({ id: "read", kind: "run_finished", read: true, created_at: "2026-12-01T13:00:00Z" }),
    ];
    const runs: Record<string, Run> = { r1: run("r1", "unconfirmed"), r2: run("r2", "finished") };
    const lines = bellItems(items, (x) => (x.run_id ? runs[x.run_id] : undefined));
    expect(lines.map((l) => [l.group, l.head.id, l.all.length])).toEqual([
      ["decisions", "new", 2],
      ["earlier", "read", 1],
      ["earlier", "done", 1],
    ]);
    expect(lines[2].resolved).toBe(true);
    expect(lines[2].unread).toBe(false);
    // The badge counts the two open requests only: the taken decision and the read item do not count.
    expect(unreadCount(items, (x) => (x.run_id ? runs[x.run_id] : undefined))).toBe(2);
  });
});
