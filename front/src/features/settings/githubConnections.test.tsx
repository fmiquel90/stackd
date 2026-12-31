import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { GithubConnection } from "@/api/types";
import { TooltipProvider } from "@/ui/overlays";

const CONNECTION: GithubConnection = {
  id: "g1",
  owner: "acme",
  slug: "stackd-acme",
  html_url: "https://github.com/apps/stackd-acme",
  install_url: "https://github.com/apps/stackd-acme/installations/new",
  installed: false,
  receives_webhooks: true,
  space_id: null,
  created_at: "2026-01-01T00:00:00Z",
};
const mocks = vi.hoisted(() => ({ list: vi.fn(), start: vi.fn(), postManifest: vi.fn() }));
vi.mock("@/api/resources", () => ({ github: mocks }));
vi.mock("@/app/SpaceContext", () => ({ useSpaces: () => ({ list: [], current: null }) }));
vi.mock("@/features/github/ConnectGithub", () => ({
  ConnectGithub: () => null,
  postManifest: mocks.postManifest,
}));

const { GithubConnections } = await import("./githubConnections");

describe("replacing a GitHub App", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockResolvedValue([CONNECTION]);
    mocks.start.mockResolvedValue({ action_url: "https://github.com/x", manifest: "{}" });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TooltipProvider>
          <GithubConnections />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });

  it.each([
    ["organization", "acme"],
    ["personal", null],
  ])("registers the new App on the %s account and leaves for GitHub", async (type, organization) => {
    fireEvent.click(await screen.findByRole("button", { name: "Replace App…" }));
    const dialog = screen.getByRole("dialog", { name: "Replace the acme App" });
    fireEvent.change(within(dialog).getByLabelText("Account type"), { target: { value: type } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create the new App on GitHub" }));
    await waitFor(() => expect(mocks.postManifest).toHaveBeenCalled());
    expect(mocks.start).toHaveBeenCalledWith({ organization, replace_app_id: "g1" });
  });
});
