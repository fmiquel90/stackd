import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { environments } from "@/api/resources";
import type { ResolvedVariable } from "@/api/types";
import { EnvInputs, groupResolved } from "./EnvInputs";

// Inputs tells the truth about the next run: dependency inputs and mocks, and what they override.

const rv = (over: Partial<ResolvedVariable>): ResolvedVariable => ({
  name: "network_name",
  injected_name: "TF_VAR_network_name",
  kind: "terraform",
  sensitive: false,
  hcl: false,
  provenance: "env",
  value: "x",
  ...over,
});

afterEach(() => vi.restoreAllMocks());

function setup(list: ResolvedVariable[]) {
  vi.spyOn(environments, "resolvedVariables").mockResolvedValue(list);
  vi.spyOn(environments, "variables").mockResolvedValue([]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <EnvInputs envId="e1" canWrite={false} />
    </QueryClientProvider>,
  );
}

describe("groupResolved", () => {
  it("puts the value used first and the overridden ones after it", () => {
    const env = rv({ provenance: "env", value: "local", shadowed: true });
    const dep = rv({ kind: "dependency", provenance: "dependency:demo-network/prod", value: "net-1" });
    const [g] = groupResolved([env, dep]);
    expect(g.winner).toBe(dep);
    expect(g.overridden).toEqual([env]);
  });
});

describe("groupResolved with a failing dependency", () => {
  it("lists a missing or sensitive output as failing, not as the value used", () => {
    const env = rv({ provenance: "env", value: "local" });
    const dep = rv({
      kind: "dependency",
      provenance: "dependency:demo-network/prod",
      missing: true,
      error: "missing_upstream_output",
      value: null,
    });
    const [g] = groupResolved([env, dep]);
    expect(g.winner).toBe(env);
    expect(g.failing).toEqual([dep]);
    expect(g.overridden).toEqual([]);
  });
});

describe("EnvInputs", () => {
  it("shows a JSON output and a sensitive output that will fail the run", async () => {
    setup([
      rv({
        name: "cidrs",
        injected_name: "TF_VAR_cidrs",
        kind: "dependency",
        provenance: "dependency:demo-network/prod",
        upstream: "demo-network/prod",
        output_name: "cidrs",
        value: ["10.0.0.0/24"],
      }),
      rv({
        name: "token",
        injected_name: "TF_VAR_token",
        kind: "dependency",
        provenance: "dependency:demo-network/prod",
        upstream: "demo-network/prod",
        output_name: "token",
        sensitive: true,
        error: "sensitive_output",
        value: null,
      }),
    ]);
    const table = await screen.findByRole("table");
    expect(within(table).getByText('["10.0.0.0/24"]')).toBeInTheDocument();
    expect(within(table).getByText(/Sensitive on demo-network\/prod, never passed on/)).toBeInTheDocument();
  });

  it("shows a dependency's value, a mock, a missing output, and an overridden env value", async () => {
    setup([
      rv({
        provenance: "env",
        value: "local-net",
        shadowed: true,
        shadowed_by: "dependency:demo-network/prod",
      }),
      rv({
        kind: "dependency",
        provenance: "dependency:demo-network/prod",
        upstream: "demo-network/prod",
        output_name: "network_name",
        value: "net-prod",
      }),
      rv({
        name: "vpc_id",
        injected_name: "TF_VAR_vpc_id",
        kind: "dependency",
        provenance: "mock",
        upstream: "demo-network/dev",
        output_name: "vpc_id",
        mock: true,
        value: "vpc-mock",
      }),
      rv({
        name: "subnet",
        injected_name: "TF_VAR_subnet",
        kind: "dependency",
        provenance: "dependency:demo-network/dev",
        upstream: "demo-network/dev",
        output_name: "subnet",
        missing: true,
        error: "missing_upstream_output",
        value: null,
      }),
    ]);
    const table = await screen.findByRole("table");
    expect(within(table).getByText("net-prod")).toBeInTheDocument();
    expect(within(table).getByText("local-net").closest("s")).not.toBeNull();
    expect(within(table).getByText(/overridden by Dependency · demo-network\/prod/)).toBeInTheDocument();
    expect(within(table).getByText("vpc-mock")).toBeInTheDocument();
    expect(within(table).getByText(/demo-network\/dev has no vpc_id output yet/)).toBeInTheDocument();
    expect(
      within(table).getByText(/Missing on demo-network\/dev, no mock — the run will fail/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/always win/)).not.toBeInTheDocument();
  });

  it("says when the resolved inputs could not be loaded", async () => {
    vi.spyOn(environments, "resolvedVariables").mockRejectedValue(new Error("boom"));
    vi.spyOn(environments, "variables").mockResolvedValue([]);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <EnvInputs envId="e1" canWrite={false} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("The resolved inputs could not be loaded")).toBeInTheDocument();
    expect(screen.queryByText(/No variables resolve/)).not.toBeInTheDocument();
  });
});
