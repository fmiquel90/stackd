import { describe, expect, it } from "vitest";
import { dockerRunCommand, formatLabels, parseLabels, workerEnv } from "./poolSetup";
import { readableError, toolVersion } from "./WorkersPage";

describe("pool labels", () => {
  it("parses the STACKD_WORKER_LABELS form and refuses what is not key=value", () => {
    expect(parseLabels("tier=prod, region = eu-west-3")).toEqual({
      labels: { tier: "prod", region: "eu-west-3" },
      error: null,
    });
    expect(parseLabels("").labels).toEqual({});
    expect(parseLabels("tier").error).toMatch(/not key=value/);
    expect(parseLabels("tier=a, tier=b").error).toMatch(/twice/);
    expect(formatLabels({ tier: "prod", n: 2 })).toBe("tier=prod, n=2");
  });
});

describe("agent start", () => {
  it("names the variables the worker really reads", () => {
    const env = workerEnv("https://stackd.example.com", "tok");
    expect(env).toContain("STACKD_API_URL=https://stackd.example.com");
    expect(env).toContain("STACKD_POOL_TOKEN=tok");
    expect(env).toContain("STACKD_RUNNER_IMAGES=");
    expect(dockerRunCommand("prod aws")).toContain("--name stackd-worker-prod-aws");
  });
});

describe("worker diagnostics", () => {
  it("reads a tool probe instead of printing the raw Python error", () => {
    expect(toolVersion("OpenTofu v1.12.2\non linux_amd64")).toBe("OpenTofu v1.12.2");
    expect(toolVersion("<error: [Errno 2] No such file or directory: 'terraform'>")).toBe("not installed");
    expect(toolVersion("<error: Command '['git']' timed out after 10 seconds>")).toBe(
      "did not answer in time",
    );
    expect(toolVersion(undefined)).toBe("—");
  });

  it("shortens an exception to its message", () => {
    expect(readableError("Traceback …\nPermissionError: [Errno 13] Permission denied: '/'")).toBe(
      "Permission denied: '/'",
    );
    expect(readableError(null)).toBe("no detail");
  });
});
