import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ApiError } from "@/api/client";
import type { Environment, Run, Space, SpaceOverview, Stack } from "@/api/types";
import { AnnouncerProvider } from "@/app/announcer";
import { ALICE, TIERS, makeEnv, makeRun } from "@/lib/__fixtures__/factories";
import { TooltipProvider } from "@/ui/overlays";

// The overview never renders an absence for an error (UX review #1), keeps every keystroke of its
// filter (§2.2), and announces live changes of the attention zone (§2.6).

const SPACE: Space = {
  id: "sp1",
  name: "demo",
  description: null,
  created_at: "2026-01-01T00:00:00Z",
  my_role: "admin",
};
const stack = (id: string, name: string) =>
  ({ id, name, space_id: "sp1", repo_url: "file:///r", tool: "opentofu", tool_version: "1.12" }) as Stack;

const api = vi.hoisted(() => ({
  overview: vi.fn(),
  bulkList: vi.fn(async (): Promise<unknown[]> => []),
  bulkCreate: vi.fn(async () => ({ id: "bp1" })),
}));

vi.mock("@/auth/session", () => ({
  useSession: () => ({ data: ALICE }),
  useIsAdmin: () => false,
}));
vi.mock("@/app/SpaceContext", () => ({
  useSpaces: () => ({ list: [SPACE], current: SPACE, spacePath: (p = "") => `/s/demo${p}` }),
}));
vi.mock("@/api/stream", () => ({ useLiveSignals: () => {} }));
vi.mock("@/api/resources", () => ({
  spaces: { overview: api.overview },
  stacks: {},
  runs: { trigger: vi.fn() },
  tiers: { list: vi.fn(async () => TIERS) },
  users: { mentionable: vi.fn(async () => []) },
  rollouts: { list: vi.fn(async () => []), create: vi.fn() },
  graphApi: { get: vi.fn(async () => ({ nodes: [], edges: [] })) },
  environmentClones: {},
  bulkPlans: { list: api.bulkList, create: api.bulkCreate },
  queue: { list: vi.fn(async () => []) },
}));

const { OverviewPage } = await import("./OverviewPage");

function Loc() {
  return <output data-testid="location">{useLocation().search}</output>;
}

function setup(url = "/s/demo") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <AnnouncerProvider>
          <MemoryRouter initialEntries={[url]}>
            <OverviewPage />
            <Loc />
          </MemoryRouter>
        </AnnouncerProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return qc;
}

const NETWORK = stack("s-net", "demo-network");
const APP = stack("s-app", "demo-app");
const envOf = (s: Stack, name: string, over: Partial<Environment> = {}) =>
  makeEnv({ id: `${s.id}-${name}`, stack_id: s.id, name, tier: name, ...over });

const ENVS = [envOf(APP, "dev"), envOf(NETWORK, "dev"), envOf(NETWORK, "prod")];
/** What the API answers for the space: its environments, each with the runs given for it. */
const overview = (runs: Record<string, Run[]> = {}, envs = ENVS): SpaceOverview => ({
  stacks: [APP, NETWORK].filter((s) => envs.some((e) => e.stack_id === s.id)),
  environments: envs.map((e) => ({ ...e, runs: runs[e.id] ?? [] })),
});

beforeEach(() => {
  api.overview.mockReset().mockResolvedValue(overview());
});
afterEach(() => vi.useRealTimers());

describe("OverviewPage — errors are not absences", () => {
  it("reads the whole space in one request", async () => {
    setup();
    await screen.findByRole("grid");
    expect(api.overview.mock.calls).toEqual([["sp1"]]);
  });

  it("does not say “No stack yet” when the space could not be loaded", async () => {
    api.overview.mockRejectedValue(new ApiError(500, "Internal Server Error"));
    setup();
    expect(await screen.findByText("The stacks of demo could not be loaded")).toBeInTheDocument();
    expect(screen.queryByText(/No stack in demo yet/)).not.toBeInTheDocument();
    api.overview.mockResolvedValue(overview());
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("grid")).toBeInTheDocument();
  });

  it("keeps the last state on screen when a refresh fails, and says so", async () => {
    const failed = makeRun({ environment_id: "s-app-dev", state: "failed" });
    api.overview.mockResolvedValue(overview({ "s-app-dev": [failed] }));
    const qc = setup();
    await screen.findByRole("grid");
    api.overview.mockRejectedValue(new ApiError(503, "Service Unavailable", "upstream down"));
    await act(() => qc.refetchQueries({ queryKey: ["space-overview"] }));
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent("demo could not be refreshed");
    expect(banner).toHaveTextContent("What follows may be out of date");
    expect(screen.getByRole("gridcell", { name: /demo-app \/ dev, failed/ })).toBeInTheDocument();

    api.overview.mockResolvedValue(overview());
    fireEvent.click(within(banner).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByRole("gridcell", { name: /demo-app \/ dev/ })).toHaveTextContent("Never run");
  });
});

describe("OverviewPage — attention", () => {
  it("links the real-input plan waiting behind a mocked run", async () => {
    const mocked = makeRun({
      id: "run-mocked",
      environment_id: "s-app-dev",
      used_mocks: true,
      created_at: "2026-10-10T20:00:00Z",
    });
    const queued = makeRun({
      id: "run-94dc5b8b",
      environment_id: "s-app-dev",
      state: "queued",
      triggered_by: "dependency",
      created_at: "2026-10-10T21:00:00Z",
    });
    api.overview.mockResolvedValue(overview({ "s-app-dev": [queued, mocked] }));
    setup();
    expect(
      await screen.findByText(/A plan with real inputs is waiting behind it — discard this one/),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open the waiting plan/ })).toHaveAttribute(
      "href",
      "/runs/run-94dc5b8b",
    );
  });

  describe("with more decisions than a group shows", () => {
    beforeEach(() => {
      const envs = Array.from({ length: 7 }, (_, i) =>
        envOf(NETWORK, `e${i}`, { tier: i < 2 ? "dev" : "prod" }),
      );
      const runs = Object.fromEntries(envs.map((e) => [e.id, [makeRun({ environment_id: e.id })]]));
      api.overview.mockResolvedValue(overview(runs, envs));
    });
    const rows = () => document.querySelectorAll("a[data-row]").length;

    it("shows five, then all of them, and keeps the choice in the URL", async () => {
      setup();
      const more = await screen.findByRole("button", { name: "Show all 7: Needs you" });
      expect(more).toHaveAttribute("aria-expanded", "false");
      expect(rows()).toBe(5);
      fireEvent.click(more);
      const fewer = screen.getByRole("button", { name: "Show fewer: Needs you" });
      expect(fewer).toHaveAttribute("aria-expanded", "true");
      expect(rows()).toBe(7);
      expect(screen.getByTestId("location")).toHaveTextContent("all=needs_you");
      fireEvent.click(fewer);
      expect(rows()).toBe(5);
      expect(screen.getByTestId("location")).toHaveTextContent("");
    });

    it("puts the filters first, applies them to the zone and says what they leave out", async () => {
      setup("/s/demo?tier=dev");
      const title = await screen.findByRole("heading", { name: "Attention 2 of 7" });
      expect(rows()).toBe(2);
      const filters = screen.getByRole("search");
      expect(filters.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fireEvent.change(screen.getByDisplayValue("All"), { target: { value: "failed" } });
      expect(
        await screen.findByText("Nothing that needs attention matches these filters."),
      ).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Attention 0 of 7" })).toBeInTheDocument();
    });
  });

  it("announces a new decision, but not on the first load", async () => {
    const qc = setup();
    await screen.findByRole("grid");
    const live = () => document.querySelector('[aria-live="polite"]')!;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(live().textContent).toBe("");

    const run = makeRun({ id: "run-new", environment_id: "s-net-prod" });
    qc.setQueryData(["space-overview", "sp1"], overview({ "s-net-prod": [run] }));
    await waitFor(() => expect(live().textContent).toBe("New decision: demo-network / prod needs you."));
  });
});

describe("OverviewPage — filter", () => {
  it("keeps every keystroke when typing fast and writes the URL once settled", async () => {
    setup();
    await screen.findByRole("grid");
    vi.useFakeTimers();
    const box = screen.getByPlaceholderText("Filter stacks or environments");
    for (const v of ["d", "de", "dem", "demo", "demo-", "demo-a", "demo-ap", "demo-app"])
      fireEvent.change(box, { target: { value: v } });
    // Another URL write lands before the filter's debounce: it must not wipe the typing.
    fireEvent.change(screen.getByDisplayValue("All"), { target: { value: "failed" } });
    expect(box).toHaveValue("demo-app");
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();
    expect(box).toHaveValue("demo-app");
    const qs = new URLSearchParams(screen.getByTestId("location").textContent ?? "");
    expect(qs.get("q")).toBe("demo-app");
    expect(qs.get("state")).toBe("failed");
  });

  it("follows the URL when the filters are cleared", async () => {
    setup("/s/demo?q=nothing-matches");
    const box = await screen.findByPlaceholderText("Filter stacks or environments");
    expect(box).toHaveValue("nothing-matches");
    fireEvent.click(await screen.findByRole("button", { name: "Clear the filters" }));
    await waitFor(() => expect(box).toHaveValue(""));
  });
});

describe("OverviewPage — bulk plan", () => {
  it("plans the environments the filters keep, minus those unselected", async () => {
    setup("/s/demo?q=demo-network");
    await screen.findByRole("grid");
    fireEvent.click(screen.getByRole("button", { name: "Plan these 2 environments…" }));
    const dialog = screen.getByRole("dialog", { name: "Plan several environments" });
    expect(dialog).toHaveTextContent("nothing is applied, even with autodeploy");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /demo-network \/ prod/ }));
    expect(dialog).toHaveTextContent("1 of 2 environments selected");
    fireEvent.click(within(dialog).getByRole("button", { name: "Plan 1 environment" }));
    await waitFor(() => expect(api.bulkCreate.mock.calls).toEqual([["sp1", ["s-net-dev"]]]));
  });

  it("says which environments will wait, and starts nothing when none is selected", async () => {
    const pending = makeRun({ environment_id: "s-net-dev", state: "unconfirmed" });
    const envs = ENVS.map((e) => (e.id === "s-net-prod" ? { ...e, locked: true } : e));
    api.overview.mockResolvedValue(overview({ "s-net-dev": [pending] }, envs));
    setup("/s/demo?q=demo-network");
    await screen.findByRole("grid");
    fireEvent.click(screen.getByRole("button", { name: "Plan these 2 environments…" }));
    const list = screen.getByRole("list", { name: "Environments to plan" });
    expect(list).toHaveTextContent("planned once its pending plan is decided");
    expect(list).toHaveTextContent("locked: planned once unlocked");
    fireEvent.click(screen.getByRole("button", { name: "Select none" }));
    expect(screen.getByRole("button", { name: "Plan 0 environments" })).toBeDisabled();
  });

  it("shows a bulk plan under way, not one that is over", async () => {
    const counts = { waiting: 0, running: 0, review: 2, failed: 0, unchanged: 5, canceled: 0 };
    const bulk = { space_id: "sp1", created_by: { id: "u", email: "bob@dev.local" }, created_at: "" };
    api.bulkList.mockResolvedValueOnce([
      { ...bulk, id: "on", counts: { ...counts, waiting: 3 } },
      { ...bulk, id: "over", counts },
    ]);
    setup();
    expect(await screen.findByText("Bulk plan by bob@dev.local")).toBeInTheDocument();
    expect(screen.getByText(/7 of 10 environments done: 2 to review · 5 unchanged\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute("href", "/bulk-plans/on");
  });
});
