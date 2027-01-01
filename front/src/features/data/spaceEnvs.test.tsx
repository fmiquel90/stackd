import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { SpaceOverview, Stack } from "@/api/types";
import { ALICE, TIERS, makeEnv, makeRun } from "@/lib/__fixtures__/factories";

// The space is one request: a burst of run events must re-read it once, not once per run, and never
// keep a state older than the last event.

const h = vi.hoisted(() => ({
  overview: vi.fn(),
  channels: [] as string[],
  signal: (() => undefined) as (s: Record<string, unknown>) => void,
}));
vi.mock("@/api/resources", () => ({
  spaces: { overview: h.overview },
  tiers: { list: async () => TIERS },
}));
vi.mock("@/api/stream", () => ({
  useLiveSignals: (channels: string[], on: typeof h.signal) => {
    h.channels = channels;
    h.signal = on;
  },
}));

const { useSpaceEnvs } = await import("./spaceEnvs");

const stack = { id: "s1", name: "net", space_id: "sp1" } as Stack;
const answer = (state: "unconfirmed" | "failed" = "unconfirmed"): SpaceOverview => ({
  stacks: [stack],
  environments: ["e1", "e2"].map((id) => ({
    ...makeEnv({ id, stack_id: "s1", name: id, tier: "dev" }),
    runs: [makeRun({ id: `r-${id}`, environment_id: id, state })],
  })),
});

const mount = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return renderHook(() => useSpaceEnvs("sp1", ALICE), { wrapper });
};
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const moved = (n = 1) => {
  for (let i = 0; i < n; i++) h.signal({ kind: "run_event", run_id: `r${i}`, to_state: "planning" });
};

beforeEach(() => {
  vi.useFakeTimers();
  h.overview.mockReset().mockImplementation(async () => answer());
});
afterEach(() => vi.useRealTimers());

describe("useSpaceEnvs", () => {
  it("builds every environment from one request and listens to each", async () => {
    const { result } = mount();
    expect(result.current.loading).toBe(true);
    await pass(10);
    expect(h.overview).toHaveBeenCalledTimes(1);
    expect(result.current.entries.map((e) => `${e.stack.name}/${e.env.name}`)).toEqual(["net/e1", "net/e2"]);
    expect(result.current.needsYou).toHaveLength(2);
    expect(h.channels).toEqual(["environment:e1", "environment:e2"]);
  });

  it("re-reads the space once for a burst of events, then at most every 2 s", async () => {
    mount();
    await pass(10);
    moved(100);
    await pass(10);
    expect(h.overview).toHaveBeenCalledTimes(2); // at once, for the whole burst
    moved(100);
    await pass(1_000);
    expect(h.overview).toHaveBeenCalledTimes(2);
    await pass(1_100);
    expect(h.overview).toHaveBeenCalledTimes(3); // the events of the gap are not lost
    await pass(10_000);
    expect(h.overview).toHaveBeenCalledTimes(3);
  });

  it("reads again after an event that lands during a read", async () => {
    const { result } = mount();
    await pass(10);
    // A slow read, started before the run failed: its answer is already out of date.
    h.overview.mockImplementationOnce(
      () => new Promise((r) => setTimeout(() => r(answer("unconfirmed")), 3_000)),
    );
    moved();
    await pass(500);
    h.overview.mockImplementation(async () => answer("failed"));
    moved();
    await pass(8_000);
    expect(result.current.entries[0].summary.outcome).toBe("failed");
    expect(h.overview).toHaveBeenCalledTimes(3);
  });

  it("keeps the last good entries when a read fails", async () => {
    const { result } = mount();
    await pass(10);
    h.overview.mockRejectedValue(new Error("down"));
    moved();
    await pass(50);
    expect(result.current.error).not.toBeNull();
    expect(result.current.loaded).toBe(true);
    expect(result.current.entries).toHaveLength(2);
  });
});
