import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ApiError } from "@/api/client";
import type { Environment, Run, Space, Stack } from "@/api/types";
import { AnnouncerProvider } from "@/app/announcer";
import { ALICE, TIERS, makeEnv, makeRun } from "@/lib/__fixtures__/factories";
import { TooltipProvider } from "@/ui/overlays";

// The overview never renders an absence for an error (UX review #1), keeps every keystroke of its
// filter (§2.2), and announces live changes of the attention zone (§2.6).

const SPACE: Space = { id: "sp1", name: "demo", description: null, created_at: "2026-01-01T00:00:00Z" };
const stack = (id: string, name: string) =>
  ({ id, name, space_id: "sp1", repo_url: "file:///r", tool: "opentofu", tool_version: "1.12" }) as Stack;

const api = vi.hoisted(() => ({
  stacks: vi.fn(),
  envs: vi.fn(),
  runs: vi.fn(),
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
  stacks: { list: api.stacks, environments: api.envs },
  runs: { list: api.runs, trigger: vi.fn() },
  tiers: { list: vi.fn(async () => TIERS) },
  users: { mentionable: vi.fn(async () => []) },
  rollouts: { list: vi.fn(async () => []), create: vi.fn() },
  graphApi: { get: vi.fn(async () => ({ nodes: [], edges: [] })) },
  environmentClones: {},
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

beforeEach(() => {
  api.stacks.mockResolvedValue([NETWORK, APP]);
  api.envs.mockImplementation(async (sid: string) =>
    sid === NETWORK.id ? [envOf(NETWORK, "dev"), envOf(NETWORK, "prod")] : [envOf(APP, "dev")],
  );
  api.runs.mockImplementation(async () => [] as Run[]);
});
afterEach(() => vi.useRealTimers());

describe("OverviewPage — errors are not absences", () => {
  it("shows a failed environment as “Couldn't load”, with a banner and a retry, never “Never run”", async () => {
    api.runs.mockImplementation(async (envId: string) => {
      if (envId === "s-net-prod") throw new ApiError(503, "Service Unavailable", "upstream down");
      return [];
    });
    setup();
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent("1 environment could not be loaded");
    expect(within(banner).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    const cell = screen.getByRole("gridcell", { name: /demo-network \/ prod/ });
    expect(cell).toHaveTextContent("Couldn't load");
    expect(cell).not.toHaveTextContent("Never run");
    expect(cell).toHaveAccessibleName(/state unknown/);
    // The attention zone says it may be incomplete instead of "nothing needs attention".
    expect(screen.getByText(/among the environments that loaded/)).toBeInTheDocument();

    // Retry refetches only what failed.
    api.runs.mockImplementation(async () => []);
    const calls = api.runs.mock.calls.length;
    fireEvent.click(within(banner).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(api.runs.mock.calls.length).toBe(calls + 1);
    expect(screen.getByRole("gridcell", { name: /demo-network \/ prod/ })).toHaveTextContent("Never run");
  });

  it("does not say “No stack yet” when the stacks could not be loaded", async () => {
    api.stacks.mockRejectedValue(new ApiError(500, "Internal Server Error"));
    setup();
    expect(await screen.findByText("The stacks of demo could not be loaded")).toBeInTheDocument();
    expect(screen.queryByText(/No stack in demo yet/)).not.toBeInTheDocument();
  });

  it("marks every cell of a stack whose environments failed to load", async () => {
    api.envs.mockImplementation(async (sid: string) => {
      if (sid === APP.id) throw new ApiError(403, "Forbidden");
      return [envOf(NETWORK, "dev")];
    });
    setup();
    expect(await screen.findByText(/the environments of 1 stack could not be loaded/i)).toBeInTheDocument();
    expect(
      screen.getByRole("gridcell", { name: /demo-app \/ dev: environments could not be loaded/ }),
    ).toHaveTextContent("Couldn't load");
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
    api.runs.mockImplementation(async (envId: string) => (envId === "s-app-dev" ? [queued, mocked] : []));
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
      api.stacks.mockResolvedValue([NETWORK]);
      api.envs.mockResolvedValue(
        Array.from({ length: 7 }, (_, i) => envOf(NETWORK, `e${i}`, { tier: i < 2 ? "dev" : "prod" })),
      );
      api.runs.mockImplementation(async (id: string) => [makeRun({ environment_id: id })]);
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

    qc.setQueryData(["env-runs", "s-net-prod"], [makeRun({ id: "run-new", environment_id: "s-net-prod" })]);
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
    api.runs.mockImplementation(async () => []);
    setup("/s/demo?q=nothing-matches");
    const box = await screen.findByPlaceholderText("Filter stacks or environments");
    expect(box).toHaveValue("nothing-matches");
    fireEvent.click(await screen.findByRole("button", { name: "Clear the filters" }));
    await waitFor(() => expect(box).toHaveValue(""));
  });
});
