import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { dependenciesApi, environments, graphApi, stacks } from "@/api/resources";
import type { Stack } from "@/api/types";
import { DependenciesPanel } from "./DependenciesPanel";

afterEach(() => vi.restoreAllMocks());

function setup() {
  vi.spyOn(graphApi, "get").mockResolvedValue({
    nodes: [
      { id: "e1", name: "dev", stack_id: "s-app", tier: "dev" },
      { id: "up", name: "dev", stack_id: "s-net", tier: "dev" },
    ],
    edges: [],
  });
  vi.spyOn(stacks, "list").mockResolvedValue([
    { id: "s-net", name: "demo-network" } as Stack,
    { id: "s-app", name: "demo-app" } as Stack,
  ]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <DependenciesPanel envId="e1" />
    </QueryClientProvider>,
  );
}

describe("DependenciesPanel", () => {
  it("flags a dependency that passes no output", async () => {
    vi.spyOn(dependenciesApi, "list").mockResolvedValue([
      { id: "d1", upstream_env_id: "up", trigger_policy: "always", references: [] },
    ]);
    setup();
    expect(
      await screen.findByText("passes no output — the plan will use module defaults"),
    ).toBeInTheDocument();
  });

  it("offers the upstream's real outputs, with free text only as an explicit fallback", async () => {
    vi.spyOn(dependenciesApi, "list").mockResolvedValue([]);
    vi.spyOn(environments, "outputs").mockResolvedValue([
      { name: "network_name", value: "net", sensitive: false },
      { name: "db_password", value: null, sensitive: true },
    ] as never);
    setup();
    await screen.findByRole("option", { name: "demo-network/dev" });
    fireEvent.change(screen.getByLabelText(/Upstream environment/), { target: { value: "up" } });
    const output = await screen.findByRole("option", { name: "network_name" });
    expect(screen.queryByRole("option", { name: "db_password" })).toBeNull();
    fireEvent.change(output.closest("select")!, { target: { value: "network_name" } });
    expect(screen.getByLabelText(/Input \(TF_VAR\)/)).toHaveValue("network_name");
    fireEvent.change(output.closest("select")!, { target: { value: "__type__" } });
    expect(screen.getByRole("button", { name: "Choose from its outputs" })).toBeInTheDocument();
  });
});
