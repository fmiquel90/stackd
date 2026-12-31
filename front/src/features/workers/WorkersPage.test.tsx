import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { Health, Role, User, WorkerPool } from "@/api/types";
import { TooltipProvider } from "@/ui/overlays";

const mocks = vi.hoisted(() => ({
  health: vi.fn(),
  logs: vi.fn(),
  workersList: vi.fn(),
  poolsList: vi.fn(),
  launches: vi.fn(),
}));
vi.mock("@/api/resources", () => ({
  observability: { health: mocks.health, logs: mocks.logs },
  workers: { list: mocks.workersList, requestDiagnostics: vi.fn(), diagnostics: vi.fn() },
  pools: { list: mocks.poolsList, launches: mocks.launches },
}));

vi.mock("@/app/SpaceContext", () => ({
  useSpaces: () => ({ list: [{ id: "sp1", name: "default" }], current: null }),
}));

// Imported after the mock.
const { WorkersPage } = await import("./WorkersPage");

const POOL: WorkerPool = {
  id: "p1",
  space_id: "sp1",
  name: "aws",
  labels: null,
  launch_mode: "on_demand",
  wakeup_url: "https://launcher.example.com/prod",
  wakeup_api_key_set: true,
  max_launches: 5,
  tools: { opentofu: ["1.12.2"] },
  created_at: "2026-11-01T00:00:00Z",
};

const healthWorker = (id: string, name: string, launch_id: string | null) => ({
  id,
  name,
  pool_id: "p1",
  pool: "aws",
  pool_labels: null,
  labels: null,
  status: "idle",
  online: true,
  last_heartbeat_at: new Date().toISOString(),
  seconds_since_heartbeat: 1,
  version: "0.1.0",
  runner: "docker",
  launch_id,
});

const HEALTH: Health = {
  status: "ok",
  env: "dev",
  version: "0.1.0",
  checks: { database: "ok" },
  workers: {
    total: 2,
    online: 2,
    items: [
      healthWorker("w1", "vm-1", null),
      healthWorker("w2", "fargate-1", "0190aaaa-0000-7000-8000-0000000a11ce"),
    ],
  },
  runs: { active: 0, queued: 0 },
  log_buffer: { size: 0, recent_warn_error: 0 },
};

function Search() {
  return <span data-testid="search">{useLocation().search}</span>;
}

function renderAs(role: Role) {
  mocks.health.mockResolvedValue(HEALTH);
  mocks.logs.mockResolvedValue({ total: 0, items: [] });
  mocks.poolsList.mockResolvedValue([POOL]);
  mocks.launches.mockResolvedValue([]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["session"], { id: "u1", email: `${role}@dev.local`, role } as User);
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <MemoryRouter initialEntries={["/workers?worker=w1"]}>
          <WorkersPage />
          <Search />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => vi.clearAllMocks());

describe("one-shot workers", () => {
  it("marks a worker started on demand, and opens its pool's launches for an admin", async () => {
    renderAs("admin");
    const badge = await screen.findByRole("button", { name: /one-shot/ });
    expect(screen.getAllByText("one-shot")).toHaveLength(1);
    expect(badge).toHaveAttribute("title", expect.stringContaining("launch 000a11ce"));
    fireEvent.click(badge);
    // Other URL state (the logs' worker filter) is kept.
    expect(screen.getByTestId("search")).toHaveTextContent("?worker=w1&launches=p1");
    expect(await screen.findByText(/Recent launches/)).toBeInTheDocument();
    // `/health` carries the launch and pool ids: no second worker list is polled for them.
    expect(mocks.workersList).not.toHaveBeenCalled();
  });

  it("shows the badge without the admin-only launches to anyone else", async () => {
    renderAs("writer");
    expect(await screen.findByText("one-shot")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /one-shot/ })).toBeNull();
    expect(mocks.poolsList).not.toHaveBeenCalled();
  });
});
