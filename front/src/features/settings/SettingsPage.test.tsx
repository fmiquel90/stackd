import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { Space } from "@/api/types";
import { KeyboardProvider } from "@/app/keyboard";
import { ThemeProvider } from "@/app/theme";
import { TooltipProvider } from "@/ui/overlays";

// Settings shows one section at a time, picked from a nav grouped by scope; the section and the
// space come from the URL, and non-admins see only the groups that concern them.

const SPACES: Space[] = [
  { id: "sp1", name: "demo", description: null, created_at: "2026-01-01T00:00:00Z", my_role: "admin" },
  { id: "sp2", name: "payments", description: null, created_at: "2026-01-01T00:00:00Z", my_role: "admin" },
];

const state = vi.hoisted(() => ({ admin: true, spaceRole: "writer" }));
const api = vi.hoisted(() => ({
  create: vi.fn(),
  setMember: vi.fn(async () => ({})),
  users: vi.fn(async () => []),
}));

vi.mock("@/auth/session", () => ({
  useIsAdmin: () => state.admin,
  useSession: () => ({ data: { id: "u1", role: state.admin ? "admin" : "writer" } }),
}));
vi.mock("@/app/SpaceContext", () => ({
  useSpaces: () => {
    const list = SPACES.map((s) => ({ ...s, my_role: state.admin ? "admin" : state.spaceRole }));
    return { list, current: list[0] };
  },
}));
vi.mock("@/api/resources", () => ({
  tiers: { list: vi.fn(async () => []) },
  stacks: { list: vi.fn(async () => []), environments: vi.fn(async () => []) },
  users: {
    list: api.users,
    update: vi.fn(),
    mentionable: vi.fn(async () => [
      { id: "u1", email: "me@dev.local", display_name: null },
      { id: "u2", email: "new@dev.local", display_name: null },
    ]),
  },
  serviceAccounts: { list: vi.fn(async () => []) },
  spaces: {
    create: api.create,
    setMember: api.setMember,
    members: vi.fn(async () => [
      {
        user_id: "u1",
        kind: "human",
        email: "me@dev.local",
        display_name: null,
        role: "admin",
        allowed_tiers: [],
        can_destroy: false,
      },
    ]),
    exportConfig: vi.fn(),
    importConfig: vi.fn(),
  },
  spaceAwsProfiles: { get: vi.fn(async () => ({})), put: vi.fn(), awsSetup: vi.fn() },
  cloudApi: {},
  observability: {
    health: vi.fn(async () => ({ env: "dev", version: "1.2.3", checks: { database: "ok" } })),
  },
}));

const { SettingsPage } = await import("./SettingsPage");

function setup(url: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <ThemeProvider>
          <KeyboardProvider>
            <MemoryRouter initialEntries={[url]}>
              <SettingsPage />
            </MemoryRouter>
          </KeyboardProvider>
        </ThemeProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("SettingsPage", () => {
  it("opens on Preferences and lists the admin groups", () => {
    state.admin = true;
    setup("/settings");
    expect(screen.getByRole("heading", { name: "Preferences" })).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    for (const label of [
      "Tiers",
      "Users",
      "Service accounts",
      "Members",
      "AWS profiles",
      "Configuration",
      "Deployment",
    ]) {
      expect(nav).toHaveTextContent(label);
    }
    expect(screen.getByRole("link", { name: "Preferences" })).toHaveAttribute("aria-current", "page");
  });

  it("shows the section and the space named in the URL", async () => {
    state.admin = true;
    setup("/settings?section=configuration&space=payments");
    expect(await screen.findByRole("heading", { name: "Configuration of payments" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Space" })).toHaveValue("payments");
    expect(screen.queryByRole("heading", { name: "Preferences" })).not.toBeInTheDocument();
  });

  it("hides the instance sections from a non-admin, even through the URL", () => {
    state.admin = false;
    setup("/settings?section=users");
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(nav).not.toHaveTextContent("Tiers");
    expect(nav).not.toHaveTextContent("Members");
    expect(nav).toHaveTextContent("Configuration");
    expect(screen.getByRole("heading", { name: "Preferences" })).toBeInTheDocument();
  });

  it("lets a space admin manage the members of their space, without the instance's user list", async () => {
    state.admin = false;
    state.spaceRole = "admin";
    api.users.mockClear();
    setup("/settings?section=members&space=payments");
    expect(await screen.findByRole("heading", { name: "Members of payments" })).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(nav).toHaveTextContent("Members");
    expect(nav).not.toHaveTextContent("Users");
    const picker = await screen.findByLabelText("Add a member");
    expect(picker).toHaveTextContent("new@dev.local");
    expect(picker).not.toHaveTextContent("me@dev.local"); // already a member
    fireEvent.change(picker, { target: { value: "u2" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to payments" }));
    await waitFor(() =>
      expect(api.setMember).toHaveBeenCalledWith(
        "sp2",
        expect.objectContaining({ user_id: "u2", role: "reader" }),
      ),
    );
    expect(api.users).not.toHaveBeenCalled();
    state.spaceRole = "writer";
  });

  it("creates a space, then opens its members", async () => {
    state.admin = true;
    api.create.mockResolvedValue({ ...SPACES[1], id: "sp3", name: "data" });
    setup("/settings?section=spaces");
    expect(screen.getByRole("link", { name: "payments" })).toHaveAttribute("href", "/s/payments");
    fireEvent.click(screen.getByRole("button", { name: "New space" }));
    const name = screen.getByRole("textbox", { name: /Name/ });
    fireEvent.change(name, { target: { value: "My Data" } });
    expect(screen.getByText(/No spaces: use dashes/)).toBeInTheDocument();
    fireEvent.change(name, { target: { value: "data" } });
    fireEvent.click(screen.getByRole("button", { name: "Create data" }));
    await waitFor(() => expect(api.create).toHaveBeenCalledWith({ name: "data", description: undefined }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("heading", { name: /^Members of/ })).toBeInTheDocument();
  });

  it("asks before the space picker drops pending edits", async () => {
    state.admin = true;
    setup("/settings?section=aws-profiles&space=demo");
    fireEvent.click(await screen.findByRole("button", { name: "Add profile" }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const picker = screen.getByRole("combobox");
    fireEvent.change(picker, { target: { value: "payments" } });
    expect(confirm).toHaveBeenCalledOnce();
    expect(picker).toHaveValue("demo");
    expect(screen.getByLabelText("Profile 1 name")).toBeInTheDocument();
    confirm.mockReturnValue(true);
    fireEvent.change(picker, { target: { value: "payments" } });
    expect(await screen.findByText("AWS profiles of payments")).toBeInTheDocument();
    confirm.mockRestore();
  });
});
