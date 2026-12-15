import { describe, expect, it } from "vitest";
import type { AuditEvent, Space, Stack } from "@/api/types";
import { makeEnv } from "@/lib/__fixtures__/factories";
import {
  actionGroups,
  apiParams,
  contextSummary,
  isConsequential,
  isSignIn,
  formatValue,
  targetOf,
  zoneLabel,
  type Lookup,
} from "./auditModel";

const stack = { id: "stack-network", space_id: "space-demo", name: "demo-network" } as Stack;
const space = { id: "space-demo", name: "demo" } as Space;
const env = makeEnv();
const lookup: Lookup = { stacks: [stack], envs: [env], spaces: [space], workers: [], users: [] };

function ev(over: Partial<AuditEvent>): AuditEvent {
  return {
    id: "e1",
    actor_kind: "user",
    actor_email: "alice@dev.local",
    action: "run.confirmed",
    target_kind: "run",
    target_id: "01a1276c-e6dd-7d3d-bd8f-7a969ce3880b",
    context: null,
    created_at: "2026-10-10T20:00:00Z",
    ...over,
  };
}

describe("audit model", () => {
  it("resolves a run target with its environment, linked", () => {
    const t = targetOf(ev({ context: { environment_id: env.id } }), lookup);
    expect(t).toEqual({
      label: "run 9ce3880b · demo-network/prod",
      to: "/runs/01a1276c-e6dd-7d3d-bd8f-7a969ce3880b",
    });
  });

  it("links an environment to its page, and names a deleted stack from the context", () => {
    expect(targetOf(ev({ target_kind: "environment", target_id: env.id }), lookup)?.to).toBe(
      "/s/demo/stacks/demo-network/envs/prod",
    );
    expect(
      targetOf(ev({ target_kind: "stack", target_id: "gone", context: { name: "e2e-x" } }), lookup),
    ).toEqual({
      label: "stack e2e-x",
      gone: true,
    });
  });

  it("summarises the context in words and never shows credential-like keys", () => {
    const e = ev({
      action: "run.applied",
      context: {
        from: "applying",
        to: "finished",
        commit: "125304e54d95",
        environment_id: env.id,
        token: "x",
        value: "y",
      },
    });
    expect(contextSummary(e, targetOf(e, lookup))).toEqual(["applying → finished", "commit 125304e"]);
    const v = ev({
      action: "variable.created",
      target_kind: "variable",
      context: { name: "region", sensitive: true, scope: "env" },
    });
    expect(contextSummary(v, targetOf(v, lookup))).toEqual(["sensitive", "scope env"]);
    const auto = ev({
      actor_kind: "system",
      actor_email: null,
      context: {
        from: "planning",
        to: "confirmed",
        via: "rollout",
        rollout_id: "r1",
        approved_by: "u1",
        approved_by_email: "alice@dev.local",
      },
    });
    expect(contextSummary(auto, targetOf(auto, lookup))).toEqual([
      "planning → confirmed",
      "auto-confirmed under the rollout approval of alice@dev.local",
      "rollout id r1",
    ]);
  });

  it("flags consequential rows and sign-ins", () => {
    expect(isConsequential("run.applied")).toBe(true);
    expect(isConsequential("run.destroy_triggered")).toBe(true);
    expect(isConsequential("run.triggered")).toBe(false);
    expect(isSignIn("auth.login")).toBe(true);
    expect(isSignIn("auth.domain_denied")).toBe(false);
  });

  it("groups actions by domain, merging unknown ones seen in events", () => {
    const groups = Object.fromEntries(actionGroups(["zeta.new_thing"]));
    expect(groups.run).toContain("run.applied");
    expect(groups.zeta).toEqual(["zeta.new_thing"]);
  });

  it("maps URL filters to the API's, the cursor overriding the end date", () => {
    const f = { actor: "u1", action: "", kind: "run", target: "r1", from: "", to: "2026-10-10" };
    const p = apiParams(f);
    expect(p).toMatchObject({ actor: "u1", target_kind: "run", target_id: "r1" });
    expect(new Date(p.to).getTime()).toBe(new Date("2026-10-10T23:59:59.999").getTime());
    expect(apiParams(f, "2026-10-01T00:00:00Z").to).toBe("2026-10-01T00:00:00Z");
  });
});

describe("readable audit values", () => {
  it("prefers the API's target label, keeping the link it resolves", () => {
    const t = targetOf(ev({ target_label: "run 9ce3880b · demo-network/prod" }), lookup);
    expect(t?.label).toBe("run 9ce3880b · demo-network/prod");
    expect(t?.to).toBe("/runs/01a1276c-e6dd-7d3d-bd8f-7a969ce3880b");
    expect(targetOf(ev({ target_label: null }), lookup)?.label).toMatch(/^run 9ce3880b/);
  });

  it("never prints [object Object]", () => {
    const e = ev({
      action: "environment.cloned",
      target_kind: "environment",
      context: {
        source: { stack: "demo-app", env: "staging" },
        tier: { before: "dev", after: "prod" },
        labels: [{ k: "tier", v: "prod" }],
      },
    });
    const text = contextSummary(e, null).join(" · ");
    expect(text).not.toContain("[object Object]");
    expect(text).toContain("source stack demo-app, env staging");
    expect(text).toContain("tier dev → prod");
    expect(formatValue({ a: { b: { c: 1 } } })).toBe("a (b 1 field)");
    expect(formatValue({ token: "x", name: "n" })).toBe("name n");
  });

  it("names the zone of a local time", () => {
    const label = zoneLabel(new Date("2026-12-13T06:04:00Z"));
    expect(label).toMatch(/^UTC([+−]\d{1,2}(:\d{2})?)?$/);
  });
});

describe("environment.updated changes", () => {
  it("reads one 'field before → after' per changed setting, without repeating the field list", async () => {
    const { contextSummary } = await import("./auditModel");
    const e = {
      action: "environment.updated",
      context: {
        fields: ["autodeploy", "backend_config"],
        changes: {
          autodeploy: { before: false, after: true },
          backend_config: { before: null, after: "set" },
        },
        name: "prod",
        tier: "prod",
      },
    } as unknown as Parameters<typeof contextSummary>[0];
    const out = contextSummary(e, null);
    expect(out).toContain("autodeploy no → yes");
    expect(out).toContain("backend config none → set");
    expect(out.some((s) => s.startsWith("fields"))).toBe(false);
    expect(out.join(" ")).not.toContain("[object Object]");
  });
});

describe("one changed field", () => {
  it("reads 'field before → after', not 'after · not before'", async () => {
    const { contextSummary } = await import("./auditModel");
    const e = {
      action: "user.disabled",
      context: { field: "disabled", before: false, after: true },
    } as unknown as Parameters<typeof contextSummary>[0];
    expect(contextSummary(e, null)).toEqual(["disabled no → yes"]);
  });
});
