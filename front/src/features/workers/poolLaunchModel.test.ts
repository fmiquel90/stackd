import { describe, expect, it } from "vitest";
import { ApiError } from "@/api/client";
import type { WorkerLaunch, WorkerPool } from "@/api/types";
import {
  createPayload,
  launchFormFrom,
  parseVersions,
  serverFieldErrors,
  updatePayload,
  validateLaunchForm,
  type LaunchForm,
} from "./poolLaunchModel";
import { launchErrorText, shortExternalId } from "./PoolLaunches";

const ON_DEMAND: WorkerPool = {
  id: "p1",
  space_id: "sp1",
  name: "aws",
  labels: null,
  launch_mode: "on_demand",
  wakeup_url: "https://launcher.example.com/prod",
  wakeup_api_key_set: true,
  max_launches: 5,
  tools: { opentofu: ["1.12.2"] },
  created_at: "2026-11-01T00:00:00Z",
};

function onDemandForm(patch: Partial<LaunchForm> = {}): LaunchForm {
  return {
    ...launchFormFrom(null),
    mode: "on_demand",
    wakeupUrl: "https://launcher.example.com/prod",
    key: "k-123",
    versions: { opentofu: "1.12.2", terraform: "" },
    ...patch,
  };
}

describe("pool launch form", () => {
  it("asks nothing of a manual pool", () => {
    expect(validateLaunchForm(launchFormFrom(null), { keySet: false })).toEqual({});
  });

  it("requires the URL, the key and a version for an on-demand pool", () => {
    const errors = validateLaunchForm({ ...launchFormFrom(null), mode: "on_demand" }, { keySet: false });
    expect(Object.keys(errors).sort()).toEqual(["tools", "wakeup_api_key", "wakeup_url"]);
    expect(validateLaunchForm(onDemandForm(), { keySet: false })).toEqual({});
  });

  it("mirrors the API's URL rules", () => {
    const err = (wakeupUrl: string) =>
      validateLaunchForm(onDemandForm({ wakeupUrl }), { keySet: false }).wakeup_url;
    expect(err("launcher.example.com")).toMatch(/absolute URL/);
    expect(err("ftp://launcher.example.com")).toMatch(/http or https/);
    expect(err("https://u:p@launcher.example.com")).toMatch(/No credentials/);
    expect(err("https://launcher.example.com/prod?stage=1")).toMatch(/query string/);
    expect(err("http://launcher:8080")).toBeUndefined();
  });

  it("requires https when the API runs in production", () => {
    const err = (wakeupUrl: string, production: boolean) =>
      validateLaunchForm(onDemandForm({ wakeupUrl }), { keySet: false, production }).wakeup_url;
    expect(err("http://launcher.example.com", true)).toBe("Use https: this API runs in production.");
    expect(err("https://launcher.example.com", true)).toBeUndefined();
    expect(err("http://launcher.example.com", false)).toBeUndefined();
  });

  it("locates the API's 422 field errors on the launch fields", () => {
    const refused = (loc: (string | number)[]) =>
      serverFieldErrors(new ApiError(422, "Validation error", undefined, [{ loc, msg: "Value error, bad" }]));
    expect(refused(["body", "wakeup_url"])).toEqual({ fields: { wakeup_url: "bad" }, rest: false });
    expect(refused(["body", "tools"])).toEqual({ fields: { tools: "bad" }, rest: false });
    expect(refused(["body", "name"])).toEqual({ fields: {}, rest: true });
    expect(refused(["body"])).toEqual({ fields: {}, rest: true });
    expect(serverFieldErrors(new ApiError(409, "Conflict"))).toEqual({ fields: {}, rest: true });
    expect(serverFieldErrors(null)).toEqual({ fields: {}, rest: false });
  });

  it("accepts exact versions only, as the API does", () => {
    expect(parseVersions("1.12.2, 1.11.0 1.12.2")).toEqual(["1.12.2", "1.11.0"]);
    const errors = validateLaunchForm(
      onDemandForm({ versions: { opentofu: "1.12", terraform: "1.9.8-rc1" } }),
      {
        keySet: false,
      },
    );
    expect(errors["tools.opentofu"]).toMatch(/^1\.12: not an exact/);
    expect(errors["tools.terraform"]).toBeUndefined();
  });

  it("bounds max launches to 1..100", () => {
    const err = (maxLaunches: string) =>
      validateLaunchForm(onDemandForm({ maxLaunches }), { keySet: false }).max_launches;
    expect(err("0")).toBeDefined();
    expect(err("101")).toBeDefined();
    expect(err("2.5")).toBeDefined();
    expect(err("100")).toBeUndefined();
  });

  it("keeps a stored key unless it is replaced or cleared", () => {
    const form = launchFormFrom(ON_DEMAND);
    expect(form.keyAction).toBe("keep");
    expect(form.key).toBe("");
    expect(validateLaunchForm(form, { keySet: true })).toEqual({});
    expect(updatePayload(form, ON_DEMAND)).toEqual({});
    // Replacing with nothing typed keeps nothing: an on-demand pool needs its key.
    expect(validateLaunchForm({ ...form, keyAction: "set" }, { keySet: true }).wakeup_api_key).toBeDefined();
    expect(updatePayload({ ...form, keyAction: "set", key: "new" }, ON_DEMAND)).toEqual({
      wakeup_api_key: "new",
    });
    expect(
      validateLaunchForm({ ...form, keyAction: "clear" }, { keySet: true }).wakeup_api_key,
    ).toBeDefined();
    expect(updatePayload({ ...form, mode: "manual", keyAction: "clear" }, ON_DEMAND)).toEqual({
      launch_mode: "manual",
      wakeup_api_key: null,
    });
    expect(
      validateLaunchForm({ ...form, keyAction: "set", key: "has space" }, { keySet: true }).wakeup_api_key,
    ).toMatch(/printable ASCII/);
  });

  it("sends only what changed", () => {
    const form = launchFormFrom(ON_DEMAND);
    expect(
      updatePayload(
        { ...form, maxLaunches: "8", versions: { opentofu: "1.12.2", terraform: "1.9.8" } },
        ON_DEMAND,
      ),
    ).toEqual({ max_launches: 8, tools: { opentofu: ["1.12.2"], terraform: ["1.9.8"] } });
    expect(updatePayload({ ...form, wakeupUrl: " " }, ON_DEMAND)).toEqual({ wakeup_url: null });
  });

  it("neither checks nor sends the settings of a pool switched to manual", () => {
    const form = {
      ...launchFormFrom(ON_DEMAND),
      mode: "manual" as const,
      wakeupUrl: "nope",
      maxLaunches: "0",
    };
    expect(validateLaunchForm(form, { keySet: true })).toEqual({});
    expect(updatePayload(form, ON_DEMAND)).toEqual({ launch_mode: "manual" });
  });

  it("builds a new pool's launch fields", () => {
    expect(createPayload(launchFormFrom(null))).toEqual({
      launch_mode: "manual",
    });
    expect(createPayload(onDemandForm())).toEqual({
      launch_mode: "on_demand",
      wakeup_url: "https://launcher.example.com/prod",
      wakeup_api_key: "k-123",
      max_launches: 5,
      tools: { opentofu: ["1.12.2"] },
    });
  });
});

describe("launches list", () => {
  it("shows the terminal error, else a pending launch's last wake-up failure", () => {
    const l = (state: WorkerLaunch["state"], error: string | null, last: string | null) =>
      ({ state, error, last_wakeup_error: last }) as WorkerLaunch;
    expect(launchErrorText(l("pending", null, "HTTP 403"))).toBe("last wake-up: HTTP 403");
    expect(launchErrorText(l("pending", null, null))).toBeNull();
    expect(launchErrorText(l("failed", "wakeup_unanswered: HTTP 403", "HTTP 403"))).toBe(
      "wakeup_unanswered: HTTP 403",
    );
    expect(launchErrorText(l("launched", null, "timeout"))).toBeNull();
  });

  it("reads a task ARN by its task id", () => {
    expect(shortExternalId("arn:aws:ecs:eu-west-1:123456789012:task/stackd/0123456789abcdef")).toBe(
      "…/0123456789abcdef",
    );
    expect(shortExternalId("short-id")).toBe("short-id");
  });
});
