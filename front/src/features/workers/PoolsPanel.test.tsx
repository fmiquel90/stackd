import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ApiError } from "@/api/client";
import type { WorkerLaunch, WorkerPool } from "@/api/types";
import { TooltipProvider } from "@/ui/overlays";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  probe: vi.fn(),
  launches: vi.fn(),
  rotateToken: vi.fn(),
}));
vi.mock("@/api/resources", () => ({ pools: mocks }));
const SPACES = [
  { id: "sp1", name: "default" },
  { id: "sp2", name: "payments" },
];
vi.mock("@/app/SpaceContext", () => ({
  useSpaces: () => ({ list: SPACES, current: SPACES[1] }),
}));

// Imported after the mock.
const { PoolsPanel } = await import("./PoolsPanel");

const MANUAL: WorkerPool = {
  id: "p0",
  space_id: "sp1",
  name: "default",
  labels: null,
  launch_mode: "manual",
  wakeup_url: null,
  wakeup_api_key_set: false,
  max_launches: 5,
  tools: null,
  created_at: "2026-11-01T00:00:00Z",
};
const ON_DEMAND: WorkerPool = {
  ...MANUAL,
  id: "p1",
  name: "aws",
  launch_mode: "on_demand",
  wakeup_url: "https://launcher.example.com/prod",
  wakeup_api_key_set: true,
  tools: { opentofu: ["1.12.2"] },
};

function renderPanel(pools: WorkerPool[], expanded: string | null = null, production = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  qc.setQueryData(["worker-pools"], pools);
  mocks.list.mockResolvedValue(pools);
  const onExpand = vi.fn();
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <MemoryRouter>
          <PoolsPanel
            expanded={expanded}
            onExpand={onExpand}
            workerName={(id) => (id === "w9" ? "fargate-1" : undefined)}
            onWorkerLogs={vi.fn()}
            production={production}
          />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { onExpand };
}

function openSettings(name: string) {
  fireEvent.click(screen.getByRole("button", { name: `Launch settings… of ${name}` }));
  return screen.getByRole("dialog");
}

afterEach(() => vi.clearAllMocks());

describe("pool creation", () => {
  it("creates a manual pool as before", async () => {
    mocks.create.mockResolvedValue({ ...MANUAL, id: "p2", name: "vm", token: "tok" });
    renderPanel([]);
    fireEvent.change(screen.getByLabelText("Pool name"), { target: { value: "vm" } });
    fireEvent.click(screen.getByRole("button", { name: "Create pool" }));
    await waitFor(() =>
      expect(mocks.create).toHaveBeenCalledWith({
        name: "vm",
        space_id: "sp2",
        launch_mode: "manual",
      }),
    );
    expect(await screen.findByText(/Pool token for vm/)).toBeInTheDocument();
    // The next step comes with the token: the worker's own variable names and a start command.
    expect(screen.getByLabelText("worker.env")).toHaveTextContent("STACKD_POOL_TOKEN=tok");
    expect(screen.getByLabelText("worker.env")).toHaveTextContent("STACKD_API_URL=http://localhost:8000");
    expect(screen.getByLabelText("Start the agent")).toHaveTextContent("--env-file worker.env");
  });

  it("creates the pool in the space picked, and shows each pool's", async () => {
    mocks.create.mockResolvedValue({ ...MANUAL, id: "p2", name: "vm", token: "tok" });
    renderPanel([MANUAL]);
    expect(screen.getByText("Space default")).toBeInTheDocument();
    const space = screen.getByLabelText("Space");
    expect(space).toHaveValue("sp2"); // the current one
    fireEvent.change(space, { target: { value: "sp1" } });
    fireEvent.change(screen.getByLabelText("Pool name"), { target: { value: "vm" } });
    fireEvent.click(screen.getByRole("button", { name: "Create pool" }));
    await waitFor(() =>
      expect(mocks.create).toHaveBeenCalledWith({ name: "vm", space_id: "sp1", launch_mode: "manual" }),
    );
  });

  it("sends the labels typed at creation", async () => {
    mocks.create.mockResolvedValue({
      ...MANUAL,
      id: "p2",
      name: "prod",
      labels: { tier: "prod" },
      token: "tok",
    });
    renderPanel([]);
    fireEvent.change(screen.getByLabelText("Pool name"), { target: { value: "prod" } });
    fireEvent.change(screen.getByLabelText("Labels (optional)"), { target: { value: "tier=prod" } });
    fireEvent.click(screen.getByRole("button", { name: "Create pool" }));
    await waitFor(() =>
      expect(mocks.create).toHaveBeenCalledWith({
        name: "prod",
        space_id: "sp2",
        labels: { tier: "prod" },
        launch_mode: "manual",
      }),
    );
  });

  it("validates an on-demand pool before sending it", async () => {
    mocks.create.mockResolvedValue({ ...ON_DEMAND, id: "p2", name: "lab", token: "tok" });
    renderPanel([]);
    const form = screen.getByRole("form", { name: "Create a pool" });
    fireEvent.change(within(form).getByLabelText("Pool name"), { target: { value: "lab" } });
    fireEvent.click(within(form).getByRole("radio", { name: /On demand/ }));
    fireEvent.click(within(form).getByRole("button", { name: "Create pool" }));
    expect(within(form).getAllByText("Required for an on-demand pool.")).toHaveLength(2);
    expect(within(form).getByText(/List at least one version/)).toBeInTheDocument();
    expect(mocks.create).not.toHaveBeenCalled();

    fireEvent.change(within(form).getByLabelText(/^Wake-up URL/), {
      target: { value: "https://launcher.example.com/prod" },
    });
    const key = within(form).getByLabelText(/^Wake-up API key/);
    expect(key).toHaveAttribute("type", "password");
    fireEvent.change(key, { target: { value: "k-123" } });
    fireEvent.change(within(form).getByLabelText(/^OpenTofu versions/), { target: { value: "1.12" } });
    expect(within(form).getByText(/1\.12: not an exact MAJOR\.MINOR\.PATCH/)).toBeInTheDocument();
    fireEvent.change(within(form).getByLabelText(/^OpenTofu versions/), { target: { value: "1.12.2" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create pool" }));
    await waitFor(() =>
      expect(mocks.create).toHaveBeenCalledWith({
        name: "lab",
        space_id: "sp2",
        launch_mode: "on_demand",
        wakeup_url: "https://launcher.example.com/prod",
        wakeup_api_key: "k-123",
        max_launches: 5,
        tools: { opentofu: ["1.12.2"] },
      }),
    );
  });

  it("shows the API's 422 field errors under their field, never the input", async () => {
    mocks.create.mockRejectedValue(
      new ApiError(422, "Validation error", "Request payload failed validation.", [
        { loc: ["body", "wakeup_url"], msg: "Value error, url must use https" },
      ]),
    );
    renderPanel([]);
    const form = screen.getByRole("form", { name: "Create a pool" });
    fireEvent.change(within(form).getByLabelText("Pool name"), { target: { value: "vm" } });
    fireEvent.click(within(form).getByRole("radio", { name: /On demand/ }));
    fireEvent.change(within(form).getByLabelText(/^Wake-up URL/), {
      target: { value: "https://launcher.example.com/prod" },
    });
    fireEvent.change(within(form).getByLabelText(/^Wake-up API key/), { target: { value: "k-123" } });
    fireEvent.change(within(form).getByLabelText(/^OpenTofu versions/), { target: { value: "1.12.2" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create pool" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The API refused the pool: see the fields marked above.");
    const url = within(form).getByLabelText(/^Wake-up URL/);
    expect(url).toHaveAttribute("aria-invalid", "true");
    expect(url).toHaveAccessibleDescription("url must use https");
  });

  it("lists in a banner the errors that have no launch field", async () => {
    mocks.create.mockRejectedValue(
      new ApiError(422, "Validation error", "Request payload failed validation.", [
        { loc: ["body", "name"], msg: "String should have at least 1 character" },
      ]),
    );
    renderPanel([]);
    const form = screen.getByRole("form", { name: "Create a pool" });
    fireEvent.change(within(form).getByLabelText("Pool name"), { target: { value: "vm" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create pool" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The API refused the pool");
    expect(alert).toHaveTextContent("name — String should have at least 1 character");
  });

  it("requires https when the API runs in production", () => {
    renderPanel([], null, true);
    const form = screen.getByRole("form", { name: "Create a pool" });
    fireEvent.click(within(form).getByRole("radio", { name: /On demand/ }));
    expect(within(form).getByText(/https: this API runs in production/)).toBeInTheDocument();
    const url = within(form).getByLabelText(/^Wake-up URL/);
    fireEvent.change(url, { target: { value: "http://launcher.example.com/prod" } });
    fireEvent.blur(url);
    expect(within(form).getByText("Use https: this API runs in production.")).toBeInTheDocument();
    fireEvent.change(url, { target: { value: "https://launcher.example.com/prod" } });
    expect(within(form).queryByText("Use https: this API runs in production.")).toBeNull();
  });
});

describe("launch settings of an existing pool", () => {
  it("shows a stored key as set, never as a value, and sends it only when replaced", async () => {
    mocks.update.mockResolvedValue({ ...ON_DEMAND, max_launches: 8 });
    renderPanel([ON_DEMAND]);
    const dialog = openSettings("aws");
    expect(within(dialog).getByText("set")).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/API key/)).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText(/^Max launches/), { target: { value: "8" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith("p1", { max_launches: 8 }));

    fireEvent.click(within(dialog).getByRole("button", { name: "Replace key" }));
    const key = within(dialog).getByLabelText(/^New wake-up API key/);
    expect(key).toHaveValue("");
    expect(key).toHaveAttribute("type", "password");
    fireEvent.change(key, { target: { value: "rotated" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.update).toHaveBeenLastCalledWith("p1", { wakeup_api_key: "rotated" }));
  });

  it("shows the API's missing-field 422 under each field", async () => {
    mocks.update.mockRejectedValue(
      new ApiError(422, "Validation error", "Request payload failed validation.", [
        { loc: ["body", "wakeup_api_key"], msg: "Field required when launch_mode is on_demand" },
        { loc: ["body", "tools"], msg: "Field required when launch_mode is on_demand" },
      ]),
    );
    renderPanel([ON_DEMAND]);
    const dialog = openSettings("aws");
    fireEvent.change(within(dialog).getByLabelText(/^Max launches/), { target: { value: "8" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "The API refused the launch settings: see the fields marked above.",
    );
    expect(within(dialog).getAllByText("Field required when launch_mode is on_demand")).toHaveLength(2);
    // Editing again clears the refused save's errors.
    fireEvent.change(within(dialog).getByLabelText(/^Max launches/), { target: { value: "9" } });
    expect(within(dialog).queryByText("Field required when launch_mode is on_demand")).toBeNull();
  });

  it("clears the key only of a pool switched to manual", async () => {
    mocks.update.mockResolvedValue({ ...ON_DEMAND, launch_mode: "manual", wakeup_api_key_set: false });
    renderPanel([ON_DEMAND]);
    const dialog = openSettings("aws");
    expect(within(dialog).queryByRole("button", { name: "Remove the stored key" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("radio", { name: /Manual/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove the stored key" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith("p1", { launch_mode: "manual", wakeup_api_key: null }),
    );
  });

  it("tests the saved wake-up and shows its outcome inline", async () => {
    mocks.probe.mockResolvedValueOnce({ ok: true, status: 200, error: null });
    renderPanel([ON_DEMAND]);
    const dialog = openSettings("aws");
    fireEvent.click(within(dialog).getByRole("button", { name: "Test wake-up" }));
    expect(await within(dialog).findByText(/The launcher answered \(HTTP 200\)/)).toBeInTheDocument();

    mocks.probe.mockResolvedValueOnce({ ok: false, status: 403, error: "HTTP 403" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Test wake-up" }));
    expect(await within(dialog).findByText(/The wake-up test failed \(HTTP 403\)/)).toBeInTheDocument();
    expect(within(dialog).getByText("HTTP 403")).toBeInTheDocument();
  });

  it("does not test an unsaved URL", () => {
    renderPanel([ON_DEMAND]);
    const dialog = openSettings("aws");
    fireEvent.change(within(dialog).getByLabelText(/^Wake-up URL/), {
      target: { value: "https://other.example.com" },
    });
    expect(within(dialog).getByRole("button", { name: "Test wake-up" })).toBeDisabled();
    expect(within(dialog).getByText("Save first: the test uses the saved URL and key.")).toBeInTheDocument();
  });

  it("cannot test a pool without a URL and key", () => {
    renderPanel([MANUAL]);
    const dialog = openSettings("default");
    expect(within(dialog).getByRole("button", { name: "Test wake-up" })).toBeDisabled();
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("shows the probe's refusal (rate limit) as a problem", async () => {
    mocks.probe.mockRejectedValue(new ApiError(429, "Too Many Requests", "Rate limit exceeded."));
    renderPanel([ON_DEMAND]);
    const dialog = openSettings("aws");
    fireEvent.click(within(dialog).getByRole("button", { name: "Test wake-up" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Rate limit exceeded.");
  });
});

describe("recent launches", () => {
  const LAUNCHES: WorkerLaunch[] = [
    {
      id: "l2",
      state: "failed",
      run_id: "0190aaaa-0000-7000-8000-00000000beef",
      wakeups: 10,
      created_at: new Date().toISOString(),
      launched_at: null,
      registered_at: null,
      finished_at: new Date().toISOString(),
      external_id: null,
      worker_id: null,
      error: "wakeup_unanswered: HTTP 403",
      last_wakeup_error: "HTTP 403",
    },
    {
      id: "l1",
      state: "registered",
      run_id: null,
      wakeups: 1,
      created_at: new Date().toISOString(),
      launched_at: new Date().toISOString(),
      registered_at: new Date().toISOString(),
      finished_at: null,
      external_id: "arn:aws:ecs:eu-west-1:123456789012:task/stackd/0123456789abcdef",
      worker_id: "w9",
      error: null,
      last_wakeup_error: null,
    },
    {
      id: "l0",
      state: "pending",
      run_id: null,
      wakeups: 2,
      created_at: new Date().toISOString(),
      launched_at: null,
      registered_at: null,
      finished_at: null,
      external_id: null,
      worker_id: null,
      error: null,
      last_wakeup_error: "timeout",
    },
  ];

  it("toggles an on-demand pool's launches through the URL", () => {
    const { onExpand } = renderPanel([MANUAL, ON_DEMAND]);
    expect(screen.queryByRole("button", { name: "Launches of default" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Launches of aws" }));
    expect(onExpand).toHaveBeenCalledWith("p1");
  });

  it("lists state in words, the task id, the worker and the error", async () => {
    mocks.launches.mockResolvedValue(LAUNCHES);
    renderPanel([ON_DEMAND], "p1");
    expect(screen.getByRole("button", { name: "Launches of aws" })).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("wakeup_unanswered: HTTP 403")).toBeInTheDocument();
    expect(mocks.launches).toHaveBeenCalledWith("p1", 20);
    expect(screen.getByText("failed", { selector: "[data-badge]" })).toBeInTheDocument();
    expect(screen.getByText("registered", { selector: "[data-badge]" })).toBeInTheDocument();
    expect(screen.getByText("…/0123456789abcdef")).toHaveAttribute(
      "title",
      "arn:aws:ecs:eu-west-1:123456789012:task/stackd/0123456789abcdef",
    );
    expect(screen.getByRole("button", { name: "fargate-1" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "0000beef" })).toHaveAttribute(
      "href",
      "/runs/0190aaaa-0000-7000-8000-00000000beef",
    );
    // A pending launch shows its last wake-up's failure; a failed one only its terminal error.
    expect(screen.getByText("last wake-up: timeout")).toBeInTheDocument();
    expect(screen.queryByText("last wake-up: HTTP 403")).toBeNull();
  });
});

describe("pool token and labels", () => {
  it("rotates a token behind a confirmation and shows the new one with the start command", async () => {
    mocks.rotateToken.mockResolvedValue({ ...MANUAL, token: "new-tok" });
    renderPanel([MANUAL]);
    fireEvent.click(screen.getByRole("button", { name: "Rotate token… of default" }));
    fireEvent.click(await screen.findByRole("button", { name: "Rotate the token of default" }));
    await waitFor(() => expect(mocks.rotateToken).toHaveBeenCalledWith("p0"));
    expect(await screen.findByLabelText("Pool token for default")).toHaveValue("new-tok");
    expect(screen.getByText(/previous token no longer works/)).toBeInTheDocument();
  });

  it("says plainly when the API cannot rotate a token", async () => {
    mocks.rotateToken.mockRejectedValue(new ApiError(404, "Not Found"));
    renderPanel([MANUAL]);
    fireEvent.click(screen.getByRole("button", { name: "Rotate token… of default" }));
    fireEvent.click(await screen.findByRole("button", { name: "Rotate the token of default" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("cannot rotate a pool token");
  });

  it("edits the pool's labels", async () => {
    mocks.update.mockResolvedValue({ ...MANUAL, labels: { tier: "prod" } });
    renderPanel([{ ...MANUAL, labels: { tier: "dev" } }]);
    expect(screen.getByText("tier=dev")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Labels… of default" }));
    const dialog = screen.getByRole("dialog");
    const input = within(dialog).getByLabelText("Labels");
    expect(input).toHaveValue("tier=dev");
    fireEvent.change(input, { target: { value: "tier" } });
    expect(within(dialog).getByText(/is not key=value/)).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "tier=prod, region=eu" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save labels" }));
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith("p0", { labels: { tier: "prod", region: "eu" } }),
    );
  });
});
