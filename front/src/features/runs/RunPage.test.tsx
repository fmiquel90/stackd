import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import type { CheckResult, Run } from "@/api/types";
import { ALICE, TIERS, makeEnv, makeRun } from "@/lib/__fixtures__/factories";
import { buildLogModel } from "@/lib/logModel";
import { TooltipProvider } from "@/ui/overlays";
import { RunPage } from "./RunPage";
import type { useRunPage } from "./useRunPage";

// The run page's own decisions (error states, queue and mock banners, friction, shortcuts), on top
// of a stubbed data hook: useRunPage's fetching is covered by useRunPage.test.tsx.

type Data = ReturnType<typeof useRunPage>;
const state = vi.hoisted(() => ({ data: null as unknown as Data, entries: [] as unknown[] }));
const getRun = vi.hoisted(() => vi.fn());

vi.mock("./useRunPage", () => ({ useRunPage: () => state.data }));
vi.mock("@/features/data/spaceEnvs", () => ({
  useSpaceEnvs: () => ({ entries: state.entries, stacks: [], loading: false, loaded: true, needsYou: [] }),
  refreshEnvironments: vi.fn(),
}));
vi.mock("@/app/SpaceContext", () => ({
  useSpaces: () => ({ list: [{ id: "space-1", name: "demo" }] }),
}));
vi.mock("@/api/resources", () => ({
  rollouts: { get: vi.fn() },
  runs: { get: getRun, confirm: vi.fn(), discard: vi.fn(), cancel: vi.fn(), trigger: vi.fn() },
  comments: { create: vi.fn(), update: vi.fn(), remove: vi.fn() },
  users: { mentionable: () => Promise.resolve([]) },
}));

const env = makeEnv();
const EMPTY_MODEL = buildLogModel([]);

function data(over: Partial<Data> = {}): Data {
  return {
    me: ALICE,
    run: makeRun({ id: "run-main" }),
    runError: null,
    refetchRun: vi.fn(),
    envError: null,
    env,
    stack: {
      id: "stack-network",
      name: "demo-network",
      space_id: "space-1",
    } as unknown as Data["stack"],
    tier: TIERS[2],
    tiersLoaded: true,
    logs: [],
    logsError: null,
    logsLoading: false,
    refetchLogs: vi.fn(),
    logModel: EMPTY_MODEL,
    threads: [],
    planText: null,
    parsed: null,
    cascade: [],
    queueEntry: null,
    queueLoaded: false,
    blocker: null,
    waiting: null,
    parent: null,
    mockUpstreams: [],
    people: [],
    emailOf: (id: string | null | undefined) =>
      id === "user-alice" ? "alice@dev.local" : id === "user-bob" ? "bob@dev.local" : null,
    ...over,
  };
}

function mount(path = "/runs/run-main") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/runs/:runId" element={<RunPage />} />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.data = data();
  state.entries = [];
});

it("names the environment of every run it triggered, also one the space no longer lists", async () => {
  const entry = (id: string, runs: Run[]) => ({
    stack: { id: "s", name: "app" },
    env: makeEnv({ id, name: id }),
    runs,
    summary: { primary: null },
  });
  const current = makeRun({ id: "run-current-11111111", environment_id: "dev" });
  const old = makeRun({ id: "run-old-22222222", environment_id: "prod", state: "finished" });
  state.entries = [entry("dev", [current]), entry("prod", [])];
  getRun.mockImplementation(async (id: string) => (id === old.id ? old : Promise.reject(new Error(id))));
  const run = makeRun({ id: "run-main", state: "finished", confirmed_at: "2026-10-10T20:00:00Z" });
  state.data = data({ run: { ...run, triggered_run_ids: [current.id, old.id] } });
  mount();
  expect((await screen.findAllByRole("link", { name: /app\/prod run/ }))[0]).toHaveAttribute(
    "href",
    `/runs/${old.id}`,
  );
  expect(screen.getAllByRole("link", { name: /app\/dev run/ })[0]).toHaveAttribute(
    "href",
    `/runs/${current.id}`,
  );
  expect(getRun.mock.calls).toEqual([[old.id]]);
});

describe("RunPage — failures are not absences", () => {
  it("shows an error with Retry for a 503, not a skeleton forever", () => {
    const refetchRun = vi.fn();
    state.data = data({
      run: null,
      env: null,
      runError: new ApiError(503, "Service Unavailable"),
      refetchRun,
    });
    mount();
    expect(screen.getByText("This run could not be loaded")).toBeInTheDocument();
    expect(screen.getByText(/Stackd failed to answer \(503\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetchRun).toHaveBeenCalledOnce();
  });

  it("shows an error for a network failure too", () => {
    state.data = data({ run: null, env: null, runError: new TypeError("Failed to fetch") });
    mount();
    expect(screen.getByText(/Stackd cannot be reached/)).toBeInTheDocument();
  });

  it("keeps “Run not found” for a 404", () => {
    state.data = data({ run: null, env: null, runError: new ApiError(404, "Not Found") });
    mount();
    expect(screen.getByText("Run not found")).toBeInTheDocument();
  });

  it("says the plan of an unconfirmed run is unavailable when its logs fail — never “no plan output”", () => {
    const refetchLogs = vi.fn();
    state.data = data({ logsError: new ApiError(500, "Internal Server Error"), refetchLogs });
    mount("/runs/run-main?tab=plan");
    expect(screen.getByText("Plan unavailable — do not confirm blind")).toBeInTheDocument();
    expect(screen.queryByText(/No plan output/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetchLogs).toHaveBeenCalledOnce();
    // The confirm friction repeats it.
    fireEvent.click(screen.getByRole("button", { name: "Confirm apply" }));
    expect(
      within(screen.getByRole("dialog")).getByText("The plan could not be displayed"),
    ).toBeInTheDocument();
  });

  it("says the logs are unavailable, not “no logs”", () => {
    state.data = data({ logsError: new ApiError(502, "Bad Gateway") });
    mount("/runs/run-main?tab=logs");
    expect(screen.getByText("Logs unavailable")).toBeInTheDocument();
    expect(screen.queryByText(/No logs for this run/)).toBeNull();
  });
});

describe("RunPage — shortcuts", () => {
  it("ends a run with Shift+D, never a bare d", () => {
    mount();
    fireEvent.keyDown(window, { key: "d" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(window, { key: "D", shiftKey: true });
    // Someone else's run on a four-eyes tier: the confirm popover opens, nothing is discarded yet.
    expect(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Discard plan" }),
    ).toBeInTheDocument();
  });
});

describe("RunPage — a cascade behind a mocked plan", () => {
  const holder = makeRun({ id: "run-holder-0001", state: "unconfirmed", used_mocks: true });

  it("names the run holding a queued run's environment, with a link", () => {
    state.data = data({
      run: makeRun({ id: "run-main", state: "queued", claimed_at: null, blocked_by_run_id: holder.id }),
      blocker: holder,
    });
    mount();
    const banner = screen.getByText(/to finish — it holds this environment/).closest("div")!;
    expect(banner).toHaveTextContent("(unconfirmed, mocked)");
    expect(within(banner).getByRole("link", { name: /run run-hold/ })).toHaveAttribute(
      "href",
      `/runs/${holder.id}`,
    );
    expect(screen.getByText("Queued — waiting for the environment.")).toBeInTheDocument();
    expect(screen.getByText(/^· Queued /)).toBeInTheDocument();
  });

  it("tells the mocked run that a real-input plan waits behind it, with Discard at hand", () => {
    const waiting = makeRun({ id: "run-waiting-01", state: "queued", triggered_by: "dependency" });
    state.data = data({
      run: makeRun({ id: "run-main", used_mocks: true, waiting_run_ids: [waiting.id] }),
      waiting,
    });
    mount();
    expect(screen.getByText(/is waiting behind this run/)).toHaveTextContent(
      "A plan with real inputs (run run-wait) is waiting behind this run.",
    );
    expect(screen.getByRole("button", { name: "Discard this run" })).toBeInTheDocument();
  });

  it("does not advise discarding a mocked plan for a pull request's plan", () => {
    const pr = makeRun({ id: "run-pr-000001", type: "proposed", state: "queued" });
    state.data = data({
      run: makeRun({ id: "run-main", used_mocks: true, waiting_run_ids: [pr.id] }),
      waiting: pr,
    });
    mount();
    expect(screen.getByText(/is queued behind this one/)).toBeInTheDocument();
    expect(screen.queryByText(/real inputs/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Discard this run" })).toBeNull();
  });

  it("explains a placeholder in plain words, naming the upstream", () => {
    state.data = data({
      run: makeRun({
        id: "run-main",
        used_mocks: true,
        variable_provenance: { TF_VAR_network_name: "mock" },
      }),
      mockUpstreams: [{ envId: "env-up", label: "demo-network/prod" }],
    });
    mount();
    expect(
      screen.getByText(
        (_, el) =>
          el?.textContent ===
          "This plan used a placeholder for network_name because demo-network/prod had no real value yet.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/always win|allow_mock_apply/)).toBeNull();
  });

  it("names the secrets a pull request's plan did not get", () => {
    state.data = data({
      run: makeRun({
        id: "run-main",
        type: "proposed",
        state: "finished",
        variable_provenance: { GITHUB_TOKEN: "withheld:env", TF_VAR_db: "withheld:stack", REGION: "env" },
      }),
    });
    mount();
    expect(
      screen.getByText(
        (_, el) => el?.textContent === "This plan did not get 2 secrets: GITHUB_TOKEN and db.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/show changes that are not real/)).toBeInTheDocument();
  });
});

describe("RunPage — a failed check shows its cause", () => {
  it("shows the hook's output and where it is defined", () => {
    const failing: CheckResult = {
      name: "policy: require owner tag",
      status: "fail",
      detail: "exit 1",
      stage: "after_plan",
      output: "missing tag owner on terraform_data.app",
      source: "platform",
      hook_scope: "stack",
    };
    state.data = data({
      run: makeRun({
        id: "run-main",
        state: "failed",
        plan_summary: null,
        finished_at: "2026-10-10T20:01:00Z",
        check_results: { results: [failing], checks: [failing] },
      }),
    });
    mount("/runs/run-main?tab=plan");
    const banner = screen
      .getByText(/failed at after_plan/)
      .closest("div[class*='rounded-base']") as HTMLElement;
    expect(within(banner).getByText("missing tag owner on terraform_data.app")).toBeInTheDocument();
    expect(within(banner).getByRole("link", { name: "demo-network settings" })).toHaveAttribute(
      "href",
      "/s/demo/stacks/demo-network?tab=settings&sub=hooks",
    );
    expect(
      screen.getByText(/Plan again plans main at its head — 2af0351, the same commit/),
    ).toBeInTheDocument();
  });

  it("maps a raw failure code to a sentence, the code kept in a title", () => {
    state.data = data({
      run: makeRun({
        id: "run-main",
        state: "failed",
        finished_at: "x",
        claimed_at: null,
        error: "missing_upstream_output:demo-network/dev:network_name",
      }),
    });
    mount();
    const title = screen.getByText("Output network_name is missing on demo-network/dev");
    expect(title).toHaveAttribute("title", "missing_upstream_output:demo-network/dev:network_name");
  });
});

describe("RunPage — identity and outcome", () => {
  it("reads “prod run …” with a space for screen readers", () => {
    mount();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/prod run /);
  });

  it("names who discarded the run", () => {
    state.data = data({
      run: makeRun({
        id: "run-main",
        state: "discarded",
        finished_at: "x",
        ended_by_user_id: "user-bob",
      }) as Run,
    });
    mount();
    expect(screen.getByText("Discarded by bob@dev.local — nothing was applied.")).toBeInTheDocument();
  });

  it("does not dock an empty action bar on a finished run (phone)", () => {
    const mq = vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) =>
        ({
          matches: q.includes("max-width: 767px"),
          media: q,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    state.data = data({
      run: makeRun({ id: "run-main", state: "finished", confirmed_at: "x", finished_at: "x" }),
    });
    const { container } = mount();
    expect(container.querySelector(".fixed")).toBeNull();
    // ...but "Plan again" stays reachable, in the page flow.
    expect(screen.getByRole("button", { name: "Plan again" })).toBeInTheDocument();
    mq.mockRestore();
  });

  it("docks the actions above the bottom navigation on a phone", () => {
    const mq = vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) =>
        ({
          matches: q.includes("max-width: 767px"),
          media: q,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    const { container } = mount();
    const docked = container.querySelector(".fixed") as HTMLElement;
    expect(docked.className).toContain("bottom-[calc(56px+env(safe-area-inset-bottom))]");
    expect(within(docked).getByRole("button", { name: "Discard" })).toBeInTheDocument();
    mq.mockRestore();
  });
});
