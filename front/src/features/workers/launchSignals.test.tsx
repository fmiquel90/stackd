import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Signal } from "@/api/stream";

const mocks = vi.hoisted(() => ({
  channels: [] as string[],
  signal: null as ((s: Signal) => void) | null,
  list: vi.fn(),
}));
vi.mock("@/api/stream", () => ({
  useLiveSignals: (channels: string[], onSignal: (s: Signal) => void) => {
    mocks.channels = channels;
    mocks.signal = onSignal;
  },
}));
vi.mock("@/api/resources", () => ({ pools: { list: mocks.list } }));

// Imported after the mocks.
const { launchesKey, useAllPoolLaunchSignals, usePoolLaunchSignals } = await import("./launchSignals");

function setup() {
  const qc = new QueryClient();
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return { qc, invalidate, wrapper };
}

afterEach(() => {
  vi.clearAllMocks();
  mocks.channels = [];
  mocks.signal = null;
});

describe("launch signals", () => {
  it("subscribes to each pool's channel and re-reads its launches and the queue on a launch event", () => {
    const { invalidate, wrapper } = setup();
    renderHook(() => usePoolLaunchSignals(["p1", "p2"]), { wrapper });
    expect(mocks.channels).toEqual(["pool:p1", "pool:p2"]);

    mocks.signal!({ kind: "launch_event", launch_id: "l1", pool_id: "p2", state: "launched" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: launchesKey("p2") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["queue"] });
    expect(invalidate).toHaveBeenCalledTimes(2);

    // A reconnect already re-read everything.
    mocks.signal!({ kind: "resync" });
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it("listens to nothing, and lists no pool, for a non-admin", () => {
    const { wrapper } = setup();
    renderHook(() => useAllPoolLaunchSignals(false), { wrapper });
    expect(mocks.channels).toEqual([]);
    expect(mocks.list).not.toHaveBeenCalled();
  });
});
