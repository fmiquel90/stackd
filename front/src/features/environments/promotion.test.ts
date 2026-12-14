import { describe, expect, it } from "vitest";
import { TIERS, makeEnv, makeRun } from "@/lib/__fixtures__/factories";
import { promotionTarget } from "./EnvPage";

const dev = makeEnv({ id: "d", name: "dev", tier: "dev", position: 0 });
const staging = makeEnv({ id: "s", name: "staging", tier: "staging", position: 1 });
const prod = makeEnv({ id: "p", name: "prod", tier: "prod", position: 2 });
const applied = (over = {}) => makeRun({ state: "finished", confirmed_at: "x", ...over });

describe("promotionTarget", () => {
  it("suggests the next env after the first successful apply", () => {
    expect(promotionTarget(dev, [dev, staging, prod], TIERS, [applied()])?.name).toBe("staging");
  });
  it("suggests nothing on the last stage, before any apply, or after the second", () => {
    expect(promotionTarget(prod, [dev, staging, prod], TIERS, [applied()])).toBeNull();
    expect(promotionTarget(dev, [dev, staging], TIERS, [])).toBeNull();
    expect(promotionTarget(dev, [dev, staging], TIERS, [applied(), applied()])).toBeNull();
    expect(promotionTarget(dev, [dev], TIERS, [applied()])).toBeNull();
  });
});
