import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, useLocation } from "react-router-dom";
import type { Space, Stack } from "@/api/types";

// The active space lives in the URL: on `/s/:space`, and in `?space=` on the instance pages, whose
// path does not name it — so a reload there, or a shared link, keeps it.

const api = vi.hoisted(() => ({ spaces: vi.fn(), stacks: vi.fn() }));
vi.mock("@/api/resources", () => ({ spaces: { list: api.spaces }, stacks: { list: api.stacks } }));

const { SpaceProvider, useEntitySpace, useSpaces } = await import("./SpaceContext");

const space = (name: string): Space => ({
  id: `id-${name}`,
  name,
  description: null,
  created_at: "2026-01-01T00:00:00Z",
  my_role: "admin",
});

function Run() {
  useEntitySpace("id-infra");
  return null;
}
function Probe() {
  const { current } = useSpaces();
  const { pathname, search } = useLocation();
  return (
    <>
      {pathname.startsWith("/runs/") && <Run />}
      <output>{`${current?.name ?? "…"} ${pathname}${search}`}</output>
      <Link to="/queue">queue</Link>
      <Link to="/queue?q=net">filtered queue</Link>
      <Link to="/s/infra">infra</Link>
      <Link to="/runs/r1">run</Link>
    </>
  );
}
const open = (url: string) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[url]}>
        <SpaceProvider>
          <Probe />
        </SpaceProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
const shows = (text: string) => waitFor(() => expect(screen.getByRole("status").textContent).toBe(text));
const click = (name: string) => fireEvent.click(screen.getByRole("link", { name }));

beforeEach(() => {
  api.spaces.mockResolvedValue([space("demo"), space("infra")]);
  api.stacks.mockResolvedValue([{ id: "s", space_id: "id-demo" } as Stack]);
});

describe("the active space", () => {
  it("follows to an instance page, in its URL", async () => {
    open("/s/infra");
    await shows("infra /s/infra");
    click("queue");
    await shows("infra /queue?space=infra");
    click("filtered queue"); // a link that does not know about spaces
    await shows("infra /queue?q=net&space=infra");
  });

  it("is the one the URL names after a reload", async () => {
    open("/settings?section=aws-profiles&space=infra");
    await shows("infra /settings?section=aws-profiles&space=infra");
  });

  it("is the default one, said in the URL, when nothing names it", async () => {
    open("/workers");
    await shows("demo /workers?space=demo");
  });

  it("stays the run's after leaving the run", async () => {
    open("/s/demo");
    await shows("demo /s/demo");
    click("run");
    await shows("infra /runs/r1");
    click("queue");
    await shows("infra /queue?space=infra");
  });

  it("falls back to the default for a space that is gone, and leaves a single space unsaid", async () => {
    const { unmount } = open("/queue?space=gone");
    await shows("demo /queue?space=gone");
    unmount();
    api.spaces.mockResolvedValue([space("demo")]);
    open("/queue");
    await shows("demo /queue");
  });
});
