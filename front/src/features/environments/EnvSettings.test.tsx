import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { environments, runs, stacks, stateApi, workers } from "@/api/resources";
import type { Environment, Worker } from "@/api/types";
import { ADMIN, BOB, TIERS, makeEnv, makeRun } from "@/lib/__fixtures__/factories";
import { TooltipProvider } from "@/ui/overlays";
import { EnvSettings, parseVarFiles, weakenings, widenedApprovers, workerCarries } from "./EnvSettings";

function renderSettings(
  env = makeEnv(),
  { sub = "general", isAdmin = false }: { sub?: string; isAdmin?: boolean } = {},
) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  qc.setQueryData(["tiers"], TIERS);
  qc.setQueryData(["hooks", "stacks", env.stack_id], []);
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <MemoryRouter>
          <EnvSettings
            env={env}
            canWrite
            isAdmin={isAdmin}
            sub={sub}
            onRenamed={() => {}}
            onDeleted={() => {}}
          />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return qc;
}

const tier = (n: string) => TIERS.find((t) => t.name === n);
type Form = Parameters<typeof weakenings>[1];
const form = (env: Environment, over: Partial<Environment> = {}): Form =>
  ({
    ...env,
    ...over,
    backend_config: {},
    labels: {},
    backend_config_file: env.backend_config_file ?? "",
  }) as Form;

afterEach(() => vi.restoreAllMocks());

describe("parseVarFiles", () => {
  it("keeps the order, trims and drops blank lines", () => {
    expect(parseVarFiles(" envs/prod.tfvars \n\n../shared/prod.tfvars\n")).toEqual([
      "envs/prod.tfvars",
      "../shared/prod.tfvars",
    ]);
    expect(parseVarFiles("")).toEqual([]);
  });
});

describe("weakenings (UX review #5)", () => {
  const prod = makeEnv({ tier: "prod" });
  const ctx = { currentTier: tier("prod"), hasState: false, widenedTo: [] as string[] | null };

  it("counts a tier change that drops four-eyes", () => {
    const w = weakenings(prod, form(prod, { tier: "dev" }), { ...ctx, targetTier: tier("dev") });
    expect(w).toContain("tier dev drops four-eyes: whoever triggers a run will be able to confirm it");
  });
  it("does not count it while the protection keeps four-eyes", () => {
    const p = makeEnv({ tier: "prod", protected: true });
    const w = weakenings(p, form(p, { tier: "staging" }), { ...ctx, targetTier: tier("staging") });
    expect(w.some((x) => x.includes("drops four-eyes"))).toBe(false);
  });
  it("counts a tier change that widens who may apply", () => {
    const dev = makeEnv({ tier: "dev" });
    const c = { ...ctx, currentTier: tier("dev"), targetTier: tier("staging") };
    expect(weakenings(dev, form(dev, { tier: "staging" }), { ...c, widenedTo: ["carol@x"] })[0]).toMatch(
      /1 more person will be able to confirm applies .*carol@x/,
    );
    expect(weakenings(dev, form(dev, { tier: "staging" }), { ...c, widenedTo: [] })).toEqual([]);
    // Unknown (not an admin): fail closed.
    expect(weakenings(dev, form(dev, { tier: "staging" }), { ...c, widenedTo: null })[0]).toMatch(
      /who may confirm applies changes/,
    );
  });
  it("counts managed state off while Stackd holds a state, or may", () => {
    const f = form(prod, { managed_state: false });
    const c = { ...ctx, targetTier: tier("prod") };
    expect(weakenings(prod, f, { ...c, hasState: true, stateVersions: 3 })[0]).toMatch(
      /the state stays in Stackd \(3 versions\); the next init uses the repository's backend — migrate/,
    );
    expect(weakenings(prod, f, { ...c, hasState: null })).toHaveLength(1);
    expect(weakenings(prod, f, { ...c, hasState: false })).toEqual([]);
  });
  it("lists who gains the apply right", () => {
    const carol = {
      ...BOB,
      id: "c",
      email: "carol@x",
      role: "approver" as const,
      allowed_tiers: ["staging"],
    };
    expect(widenedApprovers([ADMIN, BOB, carol], "dev", "staging")).toEqual(["carol@x"]);
  });
});

describe("workerCarries", () => {
  const w = (labels: Record<string, string>, status = "idle") =>
    ({ labels, status, space_id: "sp1" }) as unknown as Worker;
  it("needs one online worker with every label", () => {
    expect(workerCarries({}, [])).toBe(true);
    expect(workerCarries({ region: "eu" }, [w({ region: "eu", tier: "prod" })])).toBe(true);
    expect(workerCarries({ region: "eu" }, [w({ region: "eu" }, "offline")])).toBe(false);
    expect(workerCarries({ region: "eu", tier: "prod" }, [w({ region: "eu" })])).toBe(false);
  });
  it("ignores the workers of another space", () => {
    expect(workerCarries({ region: "eu" }, [w({ region: "eu" })], "sp1")).toBe(true);
    expect(workerCarries({ region: "eu" }, [w({ region: "eu" })], "sp2")).toBe(false);
  });
});

describe("EnvSettings", () => {
  it("shows the env's var files, one per line, whatever the state backend", () => {
    renderSettings(makeEnv({ managed_state: true, var_files: ["a.tfvars", "b.tfvars"] }), {
      sub: "variables",
    });
    expect((screen.getByLabelText(/Variable files/) as HTMLTextAreaElement).value).toBe("a.tfvars\nb.tfvars");
  });

  it("saves the edited list in order", async () => {
    const update = vi.spyOn(environments, "update").mockResolvedValue(makeEnv());
    renderSettings(makeEnv(), { sub: "variables" });
    fireEvent.change(screen.getByLabelText(/Variable files/), {
      target: { value: "envs/prod.tfvars\n../shared/prod.tfvars" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save settings/ }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][1].var_files).toEqual(["envs/prod.tfvars", "../shared/prod.tfvars"]);
  });

  it("has a sub-navigation with the Danger zone last, for admins only", () => {
    vi.spyOn(runs, "list").mockResolvedValue([]);
    vi.spyOn(stateApi, "versions").mockResolvedValue([]);
    renderSettings(makeEnv(), { isAdmin: true });
    const nav = screen.getByRole("navigation", { name: "Environment settings" });
    const labels = within(nav)
      .getAllByRole("button")
      .map((b) => b.textContent);
    expect(labels).toEqual([
      "General",
      "Protections",
      "State",
      "Variables & labels",
      "Hooks",
      "Notifications",
      "Cloud (OIDC)",
      "Danger zone",
    ]);
  });

  it("asks for the typed name before moving prod to a tier without four-eyes", async () => {
    const update = vi.spyOn(environments, "update").mockResolvedValue(makeEnv());
    renderSettings(makeEnv({ tier: "prod" }));
    fireEvent.change(screen.getByLabelText(/^Tier/), { target: { value: "dev" } });
    fireEvent.click(screen.getByRole("button", { name: /Save settings/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("tier dev drops four-eyes");
    expect(update).not.toHaveBeenCalled();
  });

  it("states the effective four-eyes and where it comes from", () => {
    renderSettings(makeEnv({ tier: "prod" }), { sub: "protections" });
    expect(screen.getByText(/required by tier prod/)).toBeInTheDocument();
    expect(screen.getByText(/already in force through tier prod/)).toBeInTheDocument();
  });

  it("locks the environment", async () => {
    const update = vi.spyOn(environments, "update").mockResolvedValue(makeEnv({ locked: true }));
    renderSettings(makeEnv(), { sub: "protections" });
    fireEvent.click(screen.getByRole("checkbox", { name: /Lock this environment/ }));
    fireEvent.click(screen.getByRole("button", { name: /Save settings/ }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][1]).toMatchObject({ locked: true });
  });

  it("explains both roles of labels and warns when no online worker carries them", async () => {
    vi.spyOn(workers, "list").mockResolvedValue([
      { labels: { tier: "dev" }, status: "idle" } as unknown as Worker,
    ]);
    vi.spyOn(stacks, "list").mockResolvedValue([]);
    renderSettings(makeEnv({ labels: { region: "eu-west-3" } }), { sub: "variables" });
    expect(
      screen.getByText(/variable sets whose selector matches these labels apply here/),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("No online worker of this space carries these labels"),
    ).toBeInTheDocument();
  });

  it("explains managed state off and requires the typed name when a state exists", async () => {
    vi.spyOn(stateApi, "versions").mockResolvedValue([
      { id: "v1", serial: 1, lineage: null, size_bytes: 10, created_by_run_id: null, created_at: "x" },
    ]);
    const update = vi.spyOn(environments, "update").mockResolvedValue(makeEnv());
    renderSettings(makeEnv({ tier: "dev", managed_state: true }), { sub: "state" });
    fireEvent.click(screen.getByLabelText(/Managed state/));
    expect(await screen.findByText(/the next init uses the repository's backend/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Save settings/ }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("migrate the state to it first");
    expect(update).not.toHaveBeenCalled();
  });

  it("blocks the deletion on an active run before asking for the name, and says the cloud stays", async () => {
    const active = makeRun({ id: "run-active-1234", state: "planning" });
    vi.spyOn(runs, "list").mockResolvedValue([active]);
    vi.spyOn(stateApi, "versions").mockResolvedValue([]);
    renderSettings(makeEnv(), { sub: "danger", isAdmin: true });
    expect(screen.getByText("Cloud resources are not destroyed")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Delete environment/ }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("A run is in progress on this environment");
    expect(within(alert).getByRole("link")).toHaveAttribute("href", "/runs/run-active-1234");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
