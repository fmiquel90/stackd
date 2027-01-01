import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { QueueEntry } from "@/api/types";
import { BlockerReason } from "./QueuePage";
import { blockerOf, type QueueRow } from "./queueModel";

function reason(entry: Partial<QueueEntry>) {
  const row: QueueRow = {
    entry: {
      run_id: "r1",
      environment_id: "e1",
      type: "tracked",
      state: "queued",
      created_at: "2026-10-10T20:00:00Z",
      claimed_at: null,
      worker_id: null,
      blocking_reason: null,
      claimable_after: null,
      claim_attempts: 0,
      ...entry,
    },
    group: "waiting",
    stack: undefined,
    env: undefined,
    worker: undefined,
  };
  render(
    <MemoryRouter>
      <BlockerReason blocker={blockerOf(row, [row], 0)} />
    </MemoryRouter>,
  );
}

describe("queue reasons of on-demand pools", () => {
  it("renders a launch under way with its last wake-up failure and a way to the workers", () => {
    reason({ blocking_reason: "launching", launch_error: "timeout" });
    expect(screen.getByText(/starting an on-demand worker/)).toBeInTheDocument();
    expect(screen.getByText("last wake-up failed: timeout")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "workers" })).toHaveAttribute("href", "/workers");
  });

  it("renders a failed launch with its error verbatim", () => {
    reason({ blocking_reason: "launch_failed", launch_error: "wakeup_unanswered: HTTP 403" });
    expect(screen.getByText(/the on-demand worker launch failed/)).toBeInTheDocument();
    expect(screen.getByText("wakeup_unanswered: HTTP 403")).toBeInTheDocument();
  });
});
