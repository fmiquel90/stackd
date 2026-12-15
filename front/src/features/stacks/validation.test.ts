import { describe, expect, it } from "vitest";
import { repoUrlError, slugError, tierFromName, variableNameError } from "./validation";

const TIERS = [{ name: "dev" }, { name: "staging" }, { name: "prod" }];

describe("slugError", () => {
  it("accepts the tier rule and explains a refusal", () => {
    expect(slugError("demo-network")).toBeNull();
    expect(slugError("")).toBeNull();
    expect(slugError("UX App With Spaces")).toMatch(/spaces|lowercase/i);
    expect(slugError("Network")).toBe("Use lowercase letters only.");
    expect(slugError("my stack")).toMatch(/No spaces/);
    expect(slugError("-x")).toMatch(/Start with/);
    expect(slugError("a_b")).toMatch(/Lowercase letters, digits and dashes/);
    expect(slugError("a".repeat(64))).toMatch(/63/);
  });
});

describe("variableNameError", () => {
  it("applies the API's key rule to both kinds", () => {
    expect(variableNameError("terraform", "network_name")).toBeNull();
    expect(variableNameError("terraform", "bad name!")).toMatch(/Letters, digits/);
    expect(variableNameError("terraform", "1st")).toMatch(/starts with a letter/);
    expect(variableNameError("environment", "AWS_REGION")).toBeNull();
    expect(variableNameError("environment", "AWS-REGION")).toBeNull();
    expect(variableNameError("environment", "AWS REGION")).toMatch(/no spaces/);
  });
});

describe("tierFromName", () => {
  it("suggests an existing tier only", () => {
    expect(tierFromName("prod", TIERS)).toBe("prod");
    expect(tierFromName("Prod", TIERS)).toBe("prod");
    expect(tierFromName("prod-eu", TIERS)).toBe("prod");
    expect(tierFromName("production", TIERS)).toBe("prod");
    expect(tierFromName("pre-prod", TIERS)).toBe("staging");
    expect(tierFromName("sandbox", TIERS)).toBeNull();
    expect(tierFromName("prod", [{ name: "dev" }])).toBeNull();
  });
});

describe("repoUrlError", () => {
  it("accepts what git clones", () => {
    for (const u of ["https://h/o/r.git", "ssh://git@h/o/r", "git@github.com:o/r.git", "file:///repos/x"])
      expect(repoUrlError(u)).toBeNull();
    expect(repoUrlError("not a url")).toMatch(/Not a repository URL/);
  });
});
