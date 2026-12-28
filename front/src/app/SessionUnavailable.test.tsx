import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import App from "@/App";

// Booting with an unanswered session check (DESIGN §6): an error is not a sign-out.

vi.mock("@/app/AppShell", () => ({ AppShell: () => <p>the app</p> }));

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let refresh: () => Response | Promise<Response>;
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.endsWith("/auth/refresh") ? refresh() : json(404, { title: "Not found" }),
    ),
  );
});
afterEach(() => vi.unstubAllGlobals());

const boot = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("booting the session", () => {
  it.each([
    ["a rate limit", () => json(429, { title: "Too Many Requests", detail: "slow down" }), /slow down/],
    ["an API failure", () => json(503, { title: "Unavailable" }), /failed to answer/],
    ["no network", () => Promise.reject(new TypeError("Failed to fetch")), /cannot be reached/],
  ])("says so on %s, and opens the app on Retry", async (_name, answer, text) => {
    refresh = answer;
    boot();
    expect(await screen.findByText("Your session could not be checked.")).toBeInTheDocument();
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Sign in with Google" })).toBeNull();

    refresh = () => json(200, { access_token: "t", user: { id: "u1", role: "approver", onboarded: true } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("the app")).toBeInTheDocument();
  });
  it("shows the login page when the API refuses the session, or on request", async () => {
    refresh = () => json(401, { title: "Not authenticated" });
    const { unmount } = boot();
    expect(await screen.findByRole("link", { name: "Sign in with Google" })).toBeInTheDocument();
    unmount();

    refresh = () => json(503, { title: "Unavailable" });
    boot();
    fireEvent.click(await screen.findByRole("button", { name: "Go to sign-in" }));
    expect(screen.getByRole("link", { name: "Sign in with Google" })).toBeInTheDocument();
  });
});
