import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ApiError } from "@/api/client";
import type { DetectedStack, GithubConnection, Role, Space } from "@/api/types";
import { TooltipProvider } from "@/ui/overlays";

const SPACE: Space = {
  id: "sp1",
  name: "demo",
  description: null,
  created_at: "2026-01-01T00:00:00Z",
  my_role: "admin",
};
const CONNECTION: GithubConnection = {
  id: "g1",
  owner: "acme",
  slug: "stackd-acme",
  html_url: "https://github.com/apps/stackd-acme",
  install_url: "https://github.com/apps/stackd-acme/installations/new",
  installed: true,
  receives_webhooks: true,
  space_id: null,
  created_at: "2026-01-01T00:00:00Z",
};
const env = (name: string, tier: string | null) => ({
  name,
  tier,
  backend_config_file: `${name}.config`,
  var_files: [`${name}.tfvars`],
});
const found = (name: string, extra: Partial<DetectedStack> = {}): DetectedStack => ({
  name,
  project_root: `src/${name}`,
  backend: "s3",
  tool: "terraform",
  tool_version: "1.14.9",
  trigger_paths: ["modules/m/**"],
  module_repos: [],
  warnings: [],
  existing_stack: null,
  environments: [env("dev", "dev"), env("shared", null)],
  ...extra,
});

const h = vi.hoisted(() => ({
  role: "admin" as Role,
  list: vi.fn(),
  start: vi.fn(),
  finish: vi.fn(),
  sync: vi.fn(),
  repositories: vi.fn(),
  detect: vi.fn(),
  importStacks: vi.fn(),
}));
vi.mock("@/auth/session", () => ({
  useIsAdmin: () => h.role === "admin",
  useSession: () => ({ data: { id: "u1", role: h.role } }),
}));
vi.mock("@/app/SpaceContext", () => ({
  useSpaces: () => ({ list: [SPACE], current: SPACE, loading: false }),
}));
vi.mock("@/api/resources", () => ({
  github: h,
  tiers: { list: vi.fn(async () => ["dev", "prod"].map((name, i) => ({ id: name, name, position: i }))) },
  stacks: { list: vi.fn(async () => [{ id: "s0", name: "taken", space_id: "sp1" }]) },
}));

const { ImportPage } = await import("./ImportPage");
const { GithubCallbackPage, GithubInstalledPage, leave } = await import("./ReturnPages");

function setup(url = "/s/demo/import") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/s/:space/import" element={<ImportPage />} />
            <Route path="/github/callback" element={<GithubCallbackPage />} />
            <Route path="/github/installed" element={<GithubInstalledPage />} />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  h.role = "admin";
  h.list.mockResolvedValue([CONNECTION]);
  h.repositories.mockResolvedValue({
    truncated: false,
    repositories: [
      { full_name: "acme/infra", default_branch: "trunk", private: true, archived: false },
      { full_name: "acme/old", default_branch: "main", private: true, archived: true },
    ],
  });
});

async function review(stacks: DetectedStack[]) {
  h.detect.mockResolvedValue({ stacks, truncated: false });
  setup();
  await screen.findByRole("option", { name: "acme/infra" });
  fireEvent.change(screen.getByLabelText("Repository"), { target: { value: "acme/infra" } });
  fireEvent.click(screen.getByRole("button", { name: "Find its stacks" }));
  await screen.findByRole("heading", { name: /found$/ });
}

describe("connecting", () => {
  it("posts the manifest to GitHub, for this space by default", async () => {
    h.list.mockResolvedValue([]);
    h.start.mockResolvedValue({ action_url: "https://github.com/x?state=s", manifest: '{"name":"n"}' });
    const posted: { action: string; manifest: FormDataEntryValue | null }[] = [];
    vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (this: HTMLFormElement) {
      posted.push({ action: this.action, manifest: new FormData(this).get("manifest") });
    });
    setup();
    fireEvent.change(await screen.findByLabelText("GitHub organization"), { target: { value: " acme " } });
    fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(h.start).toHaveBeenCalledWith({ organization: "acme", space_id: "sp1" });
    expect(posted[0]).toEqual({ action: "https://github.com/x?state=s", manifest: '{"name":"n"}' });
  });

  it("tells a writer to ask an administrator", async () => {
    h.role = "writer";
    h.list.mockResolvedValue([]);
    setup();
    expect(await screen.findByText(/Ask an instance administrator/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect GitHub" })).toBeNull();
  });

  it("asks to install an App that is not", async () => {
    h.list.mockResolvedValue([{ ...CONNECTION, installed: false }]);
    setup();
    const link = await screen.findByRole("link", { name: "Install it on GitHub" });
    expect(link).toHaveAttribute("href", CONNECTION.install_url);
    expect(h.repositories).not.toHaveBeenCalled();
  });

  it("sends the code once, then goes on to install the App", async () => {
    h.finish.mockResolvedValue({ ...CONNECTION, installed: false });
    const to = vi.spyOn(leave, "to").mockImplementation(() => {});
    setup("/github/callback?code=c0&state=st");
    await waitFor(() => expect(to).toHaveBeenCalledWith(CONNECTION.install_url));
    expect(h.finish).toHaveBeenCalledTimes(1);
    expect(h.finish.mock.calls[0][0]).toEqual({ code: "c0", state: "st" });
  });

  it("shows why GitHub was not connected", async () => {
    h.finish.mockRejectedValue(new ApiError(400, "GitHub connection refused", "Start it again."));
    setup("/github/callback?code=c0&state=st");
    expect(await screen.findByText("Start it again.")).toBeInTheDocument();
  });

  it("checks the installation with the API, then opens the import", async () => {
    h.list.mockResolvedValue([{ ...CONNECTION, installed: false }]);
    h.sync.mockResolvedValue(CONNECTION);
    setup("/github/installed?installation_id=666&setup_action=install");
    expect(await screen.findByRole("heading", { name: "Import from GitHub" })).toBeInTheDocument();
    expect(h.sync).toHaveBeenCalledWith("g1");
  });

  it("explains an installation that waits for an organization owner", () => {
    setup("/github/installed?setup_action=request");
    expect(screen.getByText(/Waiting for an owner/)).toBeInTheDocument();
    expect(h.sync).not.toHaveBeenCalled();
  });
});

describe("importing", () => {
  it("fills the default branch and leaves archived repositories out", async () => {
    await review([found("app")]);
    expect(screen.queryByRole("option", { name: "acme/old" })).toBeNull();
    expect(h.detect).toHaveBeenCalledWith("g1", {
      space_id: "sp1",
      repository: "acme/infra",
      branch: "trunk",
    });
  });

  it("creates only what is ticked, and never an environment without a tier", async () => {
    h.importStacks.mockResolvedValue({ stack_ids: ["n1"], environments: 1 });
    await review([found("app"), found("db"), found("net", { existing_stack: "network" })]);
    expect(screen.getByText("Nothing selected.")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "net" })).toBeDisabled();
    expect(screen.getByText("Already the stack network")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox", { name: "app" }));
    expect(await screen.findAllByRole("option", { name: "prod" })).toHaveLength(2);
    expect(screen.getByLabelText("Tier of app/dev")).toHaveValue("dev");
    expect(screen.getByLabelText("Tier of app/shared")).toHaveValue("");
    expect(screen.getByText("1 environment without a tier will not be created.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create 1 stack, 1 environment" }));
    expect(await screen.findByText("1 stack and 1 environment created")).toBeInTheDocument();
    expect(h.importStacks).toHaveBeenCalledWith("g1", {
      space_id: "sp1",
      repository: "acme/infra",
      stacks: [
        {
          name: "app",
          project_root: "src/app",
          tool: "terraform",
          tool_version: "1.14.9",
          trigger_paths: ["modules/m/**"],
          module_repos: [],
          environments: [
            {
              name: "dev",
              tier: "dev",
              branch: "trunk",
              managed_state: false,
              backend_config_file: "dev.config",
              var_files: ["dev.tfvars"],
            },
          ],
        },
      ],
    });
  });

  it("refuses a name already used, and one used twice", async () => {
    await review([found("app"), found("db")]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
    const [first] = screen.getAllByLabelText("Stack name");
    fireEvent.change(first, { target: { value: "taken" } });
    expect(await screen.findByText(/already has this name/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Create 2 stacks/ })).toBeDisabled();
    fireEvent.change(first, { target: { value: "db" } });
    expect(screen.getAllByText(/Two stacks have this name/)).toHaveLength(2);
    fireEvent.change(first, { target: { value: "app" } });
    expect(screen.getByRole("button", { name: /^Create 2 stacks/ })).toBeEnabled();
  });

  it("selects only the stacks shown by the filter", async () => {
    await review([found("app"), found("db")]);
    fireEvent.change(screen.getByLabelText("Filter the stacks"), { target: { value: "db" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Select the 1 stack shown" }));
    fireEvent.change(screen.getByLabelText("Filter the stacks"), { target: { value: "" } });
    expect(screen.getByRole("checkbox", { name: "db" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "app" })).not.toBeChecked();
  });

  it("keeps the review when the import is refused", async () => {
    h.importStacks.mockRejectedValue(new ApiError(409, "Conflict", "Stack 'app' exists."));
    await review([found("app", { warnings: ["No version is pinned."] })]);
    fireEvent.click(screen.getByRole("checkbox", { name: "app" }));
    expect(screen.getByText("No version is pinned.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Create 1 stack/ }));
    expect(await screen.findByText("Nothing was imported")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "app" })).toBeChecked();
  });
});
