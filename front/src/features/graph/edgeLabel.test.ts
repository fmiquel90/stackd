import { describe, expect, it } from "vitest";
import { edgeLabel } from "./GraphPage";

const e = (outputs: string[], references: number) => ({ outputs, edge: { references } });

describe("edgeLabel", () => {
  it("says what a dependency passes, never '0 refs'", () => {
    expect(edgeLabel(e([], 0))).toBe("no outputs passed");
    expect(edgeLabel(e([], 1))).toBe("1 output passed");
    expect(edgeLabel(e([], 3))).toBe("3 outputs passed");
    expect(edgeLabel(e(["vpc_id"], 1))).toBe("vpc_id");
    expect(edgeLabel(e(["a", "b", "c"], 3))).toBe("a, b +1");
  });
});
