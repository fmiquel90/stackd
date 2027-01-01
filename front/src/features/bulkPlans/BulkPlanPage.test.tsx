import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import type { BulkPlan, BulkPlanRun } from "@/api/resources";
import { reviewReasons, runsOf } from "./bulkPlanModel";

const api = vi.hoisted(() => ({
  get: vi.fn(),
  create: vi.fn(async () => ({ id: "bp2" })),
  cancel: vi.fn(),
  trigger: vi.fn(async () => ({ id: "r-new" })),
  role: "writer",
}));
vi.mock("@/api/resources", () => ({ bulkPlans: api, runs: { trigger: api.trigger } }));
vi.mock("@/api/stream", () => ({ useLiveSignals: () => {} }));
vi.mock("@/app/SpaceContext", () => ({
  useSpaces: () => ({ list: [{ id: "sp1", name: "demo", my_role: api.role }] }),
  useEntitySpace: () => {},
}));
vi.mock("@/features/queue/queueModel", async (original) => ({
  ...(await original<typeof import("@/features/queue/queueModel")>()),
  useQueueRows: () => ({
    rows: [{ entry: { run_id: "r-wait", blocking_reason: "env_locked" }, group: "waiting" }],
    onlineWorkers: 1,
  }),
}));

const { BulkPlanPage } = await import("./BulkPlanPage");

const NONE = { waiting: 0, running: 0, review: 0, failed: 0, unchanged: 0, canceled: 0 };
const EMPTY = { add: 0, change: 0, destroy: 0 };
const run = (name: string, patch: Partial<BulkPlanRun>): BulkPlanRun => ({
  run_id: `r-${name}`,
  environment_id: `e-${name}`,
  stack_name: name,
  env_name: "prod",
  tier: "prod",
  autodeploy: false,
  state: "finished",
  outcome: "review",
  has_changes: true,
  plan_summary: EMPTY,
  used_mocks: false,
  used_secret_fallback: false,
  warned_checks: [],
  error: null,
  commit_sha: null,
  finished_at: null,
  ...patch,
});
const bulk = (runs: BulkPlanRun[]): BulkPlan => {
  const counts = { ...NONE };
  for (const r of runs) counts[r.outcome] += 1;
  return {
    id: "bp1",
    space_id: "sp1",
    created_by: { id: "u1", email: "alice@dev.local" },
    created_at: "2027-01-01T10:00:00Z",
    counts,
    runs,
  };
};
function Loc() {
  return <output data-testid="at">{useLocation().pathname}</output>;
}
function setup(runs: BulkPlanRun[]) {
  api.get.mockResolvedValue(bulk(runs));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/bulk-plans/bp1"]}>
        <Routes>
          <Route path="/bulk-plans/:bulkPlanId" element={<BulkPlanPage />} />
          <Route path="*" element={null} />
        </Routes>
        <Loc />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const MIXED = [
  run("add", { plan_summary: { ...EMPTY, add: 2 } }),
  run("drop", { plan_summary: { ...EMPTY, destroy: 1 }, autodeploy: true }),
  run("same", { outcome: "unchanged", has_changes: false }),
  run("broken", { outcome: "failed", state: "failed", has_changes: null, plan_summary: null }),
  run("wait", { outcome: "waiting", state: "queued", has_changes: null, plan_summary: null }),
];

beforeEach(() => {
  vi.clearAllMocks();
  api.role = "writer";
});

describe("what a plan says", () => {
  it("gives every reason a plan needs a look, in words", () => {
    expect(reviewReasons(run("x", {}))).toEqual(["only outputs change"]);
    const unsure = run("x", { has_changes: false, used_mocks: true, warned_checks: ["cost"] });
    expect(reviewReasons(unsure)).toEqual([
      "planned with a mock: the result may differ with the real value",
      "warning from cost",
    ]);
    expect(reviewReasons(run("x", { plan_summary: { ...EMPTY, add: 1 } }))).toEqual([]);
  });

  it("puts what destroys first, and what is only unsure last", () => {
    const unsure = run("unsure", { has_changes: false, used_mocks: true });
    expect(runsOf([unsure, ...MIXED], "review").map((r) => r.stack_name)).toEqual(["drop", "add", "unsure"]);
  });
});

describe("BulkPlanPage", () => {
  it("sorts the environments by what there is to do", async () => {
    setup(MIXED);
    const review = await screen.findByRole("table", { name: "Plans to review" });
    expect(
      within(review)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["drop / prod", "add / prod"]);
    expect(review).toHaveTextContent("+0 ~0 −1");
    expect(screen.getByText("4 of 5 environments done")).toBeInTheDocument();
    expect(screen.getByText("Waiting: the environment is locked")).toBeInTheDocument();
    expect(screen.getByText("Unchanged").closest("details")).not.toHaveAttribute("open");
  });

  it("plans again only what failed, in a new bulk plan", async () => {
    setup(MIXED);
    fireEvent.click(await screen.findByRole("button", { name: "Plan the failed one again" }));
    await waitFor(() => expect(screen.getByTestId("at")).toHaveTextContent("/bulk-plans/bp2"));
    expect(api.create.mock.calls).toEqual([["sp1", ["e-broken"]]]);
  });

  it("starts a normal run from a plan, and asks first where it would apply by itself", async () => {
    setup(MIXED);
    fireEvent.click(await screen.findByRole("button", { name: "Plan to apply drop / prod" }));
    expect(screen.getByText(/the new plan applies by itself/)).toBeInTheDocument();
    expect(api.trigger).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Plan and apply" }));
    await waitFor(() => expect(screen.getByTestId("at")).toHaveTextContent("/runs/r-new"));
    expect(api.trigger.mock.calls).toEqual([["e-drop"]]);
  });

  it("cancels what has not started", async () => {
    setup(MIXED);
    api.cancel.mockResolvedValue(
      bulk(MIXED.map((r) => (r.outcome === "waiting" ? { ...r, outcome: "canceled" as const } : r))),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Cancel the rest" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel the rest" }).at(-1)!);
    expect(await screen.findByText("Canceled")).toBeInTheDocument();
    expect(screen.queryByText("In progress")).toBeNull();
  });

  it("says plainly that nothing changes", async () => {
    setup([run("same", { outcome: "unchanged", has_changes: false })]);
    expect(await screen.findByText("Nothing to change in this environment.")).toBeInTheDocument();
  });

  it("offers a reader no action", async () => {
    api.role = "reader";
    setup(MIXED);
    await screen.findByRole("table", { name: "Plans to review" });
    expect(screen.queryByRole("button")).toBeNull();
  });
});
