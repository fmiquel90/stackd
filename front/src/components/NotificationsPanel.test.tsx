import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "@/api/client";
import { TooltipProvider } from "@/ui/overlays";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  test: vi.fn(),
}));
vi.mock("@/api/resources", () => ({ notificationsApi: mocks }));

const { NotificationsPanel, urlProblem } = await import("./NotificationsPanel");

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <NotificationsPanel scope="environments" id="e1" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => vi.clearAllMocks());

describe("urlProblem", () => {
  it("asks for https before the API refuses", () => {
    expect(urlProblem("")).toBeUndefined();
    expect(urlProblem("https://hooks.slack.com/x")).toBeUndefined();
    expect(urlProblem("http://example.com")).toMatch(/must start with https:\/\//);
    expect(urlProblem("hooks.slack.com/x")).toMatch(/https/);
  });
});

describe("NotificationsPanel", () => {
  it("says up front that only https URLs are accepted, and blocks an http one", async () => {
    mocks.list.mockResolvedValue([]);
    renderPanel();
    expect(await screen.findByText("No notification targets.")).toBeInTheDocument();
    expect(screen.getByText(/refuses private or internal/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "ops" } });
    fireEvent.change(screen.getByLabelText("Webhook URL"), { target: { value: "http://example.com" } });
    expect(screen.getByLabelText("Webhook URL")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/must start with https:\/\//)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add target" })).toBeDisabled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("shows the API's refusal on the field and in words", async () => {
    mocks.list.mockResolvedValue([]);
    mocks.create.mockRejectedValueOnce(
      new ApiError(422, "Unprocessable", "payload failed validation", [
        { loc: ["body", "url"], msg: "url host 'intranet' resolves to a non-public address" },
      ]),
    );
    renderPanel();
    await screen.findByText("No notification targets.");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "ops" } });
    fireEvent.change(screen.getByLabelText("Webhook URL"), { target: { value: "https://intranet/hook" } });
    fireEvent.click(screen.getByRole("button", { name: "Add target" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalled());
    expect(await screen.findByText("The target was not added")).toBeInTheDocument();
    expect(screen.getAllByText(/resolves to a non-public address/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByLabelText("Webhook URL")).toHaveAttribute("aria-invalid", "true");
  });

  it("says why a test delivery failed", async () => {
    mocks.list.mockResolvedValue([
      {
        id: "t1",
        target_kind: "environment",
        target_id: "e1",
        name: "ops",
        kind: "slack",
        url: "https://hooks.slack.com/x",
        on_states: ["failed"],
        enabled: true,
      },
    ]);
    mocks.test.mockRejectedValueOnce(new ApiError(502, "Test delivery failed", "HTTP 404 from the endpoint"));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Send a test to ops" }));
    expect(
      await screen.findByText(/The test did not arrive: HTTP 404 from the endpoint/),
    ).toBeInTheDocument();
  });

  it("does not say there is no target when the list failed to load", async () => {
    mocks.list.mockRejectedValue(new ApiError(500, "Internal error"));
    renderPanel();
    expect(await screen.findByText("The notification targets could not be loaded")).toBeInTheDocument();
    expect(screen.queryByText("No notification targets.")).not.toBeInTheDocument();
  });
});
