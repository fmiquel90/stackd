import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { Space } from "@/api/types";
import { KeyboardProvider } from "@/app/keyboard";
import { ThemeProvider } from "@/app/theme";
import { TooltipProvider } from "@/ui/overlays";

// Settings shows one section at a time, picked from a nav grouped by scope; the section and the
// space come from the URL, and non-admins see only the groups that concern them.

const SPACES: Space[] = [
  { id: "sp1", name: "demo", description: null, created_at: "2026-01-01T00:00:00Z" },
  { id: "sp2", name: "payments", description: null, created_at: "2026-01-01T00:00:00Z" },
];

const state = vi.hoisted(() => ({ admin: true }));

vi.mock("@/auth/session", () => ({
  useIsAdmin: () => state.admin,
  useSession: () => ({ data: { id: "u1", role: state.admin ? "admin" : "writer" } }),
}));
vi.mock("@/app/SpaceContext", () => ({
  useSpaces: () => ({ list: SPACES, current: SPACES[0] }),
}));
vi.mock("@/api/resources", () => ({
  tiers: { list: vi.fn(async () => []) },
  stacks: { list: vi.fn(async () => []), environments: vi.fn(async () => []) },
  users: { list: vi.fn(async () => []), update: vi.fn() },
  serviceAccounts: { list: vi.fn(async () => []) },
  spaces: { members: vi.fn(async () => []), exportConfig: vi.fn(), importConfig: vi.fn() },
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
