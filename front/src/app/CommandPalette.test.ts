import { describe, expect, it, vi } from "vitest";
import type { Run } from "@/api/types";

vi.mock("@/app/SpaceContext", () => ({ useSpaces: () => ({}) }));
const { runsMatching } = await import("./CommandPalette");

const r = (id: string, created_at: string) => ({ id, created_at }) as unknown as Run;

describe("runsMatching", () => {
  const cached = [
    r("01936f2a-0000-7000-8000-00009ce3880b", "2026-12-01T10:00:00Z"),
    r("01936f2a-1111-7000-8000-0000aaaa1111", "2026-12-01T11:00:00Z"),
    r("01936f2a-0000-7000-8000-00009ce3880b", "2026-12-01T10:00:00Z"), // the same run, cached twice
  ];

  it("matches the short id (the last 8 characters) and the start of a full id, once each", () => {
    expect(runsMatching("9ce3880b", cached).map((x) => x.id)).toEqual([
      "01936f2a-0000-7000-8000-00009ce3880b",
    ]);
    expect(runsMatching("01936F2A", cached).map((x) => x.id)).toEqual([
      "01936f2a-1111-7000-8000-0000aaaa1111",
      "01936f2a-0000-7000-8000-00009ce3880b",
    ]);
    expect(runsMatching("deadbeef", cached)).toEqual([]);
  });
});
