import { describe, expect, it } from "vitest";
import type { Environment, Run, Stack } from "@/api/types";
import { ALICE, BOB, TIERS, makeEnv, makeRun } from "@/lib/__fixtures__/factories";
import { summarizeEnv } from "@/lib/envSummary";
import { runRights, whoMayConfirm } from "@/lib/permissions";
import type { EnvEntry } from "@/features/data/spaceEnvs";
import {
  attentionOf,
  failureReason,
  groupAttention,
  isStalePlan,
  matchesState,
  matrixLines,
  tierColumns,
  waitingBehind,
} from "./attention";

const STACK = { id: "stack-network", name: "demo-network", space_id: "space-demo" } as Stack;

function entry(env: Environment, runs: Run[], me = ALICE): EnvEntry {
  const summary = summarizeEnv(env, runs);
  const tier = TIERS.find((t) => t.name === env.tier);
  const pending = summary.primary?.state === "unconfirmed" ? summary.primary : null;
  const rights = pending ? runRights(pending, env, tier, me) : null;
  return {
    stack: STACK,
    env,
    tier,
    runs,
    summary,
    rights,
    whoMayConfirm: pending && rights ? whoMayConfirm(pending, env, rights) : null,
  };
}

describe("attentionOf", () => {
  it("puts a pending run the viewer can confirm in 'needs you', and the same run in 'waiting' for bob", () => {
    const run = makeRun();
    expect(attentionOf(entry(makeEnv(), [run]), "/env")?.group).toBe("needs_you");
    const forBob = attentionOf(entry(makeEnv(), [run], BOB), "/env");
    expect(forBob?.group).toBe("waiting");
    expect(forBob?.reason).toBe("needs an approver with tier prod other than the person who triggered it");
  });
  it("blocks a mocked plan for everyone", () => {
    expect(attentionOf(entry(makeEnv(), [makeRun({ used_mocks: true })]), "/env")?.group).toBe("blocked");
  });
  it("keeps a pending prod decision visible behind a newer canceled run (audit C1)", () => {
    const pending = makeRun({ created_at: "2026-10-10T20:00:00Z" });
    const canceled = makeRun({ state: "canceled", created_at: "2026-10-10T20:05:00Z" });
    expect(attentionOf(entry(makeEnv(), [canceled, pending]), "/env")?.group).toBe("needs_you");
  });
  it("lists failures and drift, and nothing for a healthy env", () => {
    expect(attentionOf(entry(makeEnv(), [makeRun({ state: "failed" })]), "/env")?.group).toBe("failed");
    const drifted = makeEnv({ drift_status: "drifted", drift_run_id: "drift-1" });
    expect(
      attentionOf(entry(drifted, [makeRun({ state: "finished", confirmed_at: "x" })]), "/env"),
    ).toMatchObject({
      group: "drift",
      href: "/runs/drift-1?tab=plan",
    });
    expect(
      attentionOf(entry(makeEnv(), [makeRun({ state: "finished", confirmed_at: "x" })]), "/env"),
    ).toBeNull();
  });
  it("lists a state changed outside Stackd with drift, opening the env page", () => {
    const changed = makeEnv({
      out_of_band_change: {
        detected_at: "2026-11-20T10:00:00Z",
        run_id: "r",
        expected_serial: 1,
        expected_lineage: "l",
        observed_serial: 2,
        observed_lineage: "l",
      },
    });
    const e = entry(changed, [makeRun({ state: "finished", confirmed_at: "x" })]);
    expect(attentionOf(e, "/env")).toMatchObject({
      group: "drift",
      href: "/env",
      reason: "the state was changed outside Stackd",
    });
    expect(matchesState(e, "drift", "/env")).toBe(true);
  });
  it("still lists a failure while a drift check waits for a worker", () => {
    const failed = makeRun({ state: "failed", created_at: "2026-10-10T19:00:00Z" });
    const drift = makeRun({ type: "proposed", triggered_by: "schedule", state: "queued" });
    const e = entry(makeEnv(), [drift, failed]);
    expect(attentionOf(e, "/env")?.group).toBe("failed");
    expect(matchesState(e, "failed", "/env")).toBe(true);
    expect(matchesState(e, "running", "/env")).toBe(false);
  });
  it("keeps the group order, the longest wait first and the latest failure first", () => {
    const at = (id: string, state: Run["state"], h: string) =>
      attentionOf(
        entry(makeEnv({ id }), [makeRun({ state, created_at: `2026-10-10T${h}:00:00Z` })]),
        "/env",
      )!;
    const groups = groupAttention([
      at("f-old", "failed", "08"),
      at("f-new", "failed", "12"),
      at("u-new", "unconfirmed", "12"),
      at("u-old", "unconfirmed", "08"),
    ]);
    expect(groups.map((g) => [g.group, g.items.map((i) => i.entry.env.id)])).toEqual([
      ["needs_you", ["u-old", "u-new"]],
      ["failed", ["f-new", "f-old"]],
    ]);
  });
  it("flags a plan computed on a commit the branch moved past", () => {
    expect(isStalePlan(makeRun({ commit_sha: "aaaaaaa" }), makeEnv({ head_sha: "bbbbbbb1" }))).toBe(true);
    expect(isStalePlan(makeRun({ commit_sha: "aaaaaaa" }), makeEnv({ head_sha: "aaaaaaa123" }))).toBe(false);
  });
});

describe("matrix columns and filters", () => {
  it("has one column per tier present, in the catalog's order", () => {
    const of = (name: string, tier: string) => entry(makeEnv({ id: name, name, tier }), []);
    const entries = [of("prod-ew1", "prod"), of("default", "dev"), of("prod-uw2", "prod"), of("dev", "dev")];
    expect(tierColumns(entries, TIERS)).toEqual(["dev", "prod"]);
    // The catalog is not there yet, or lacks the tier: still a column, after the known ones.
    expect(tierColumns([...entries, of("lab", "lab")], TIERS)).toEqual(["dev", "prod", "lab"]);
  });
  it("gives a stack as many lines as environments in its fullest tier", () => {
    const of = (name: string, tier: string, position: number) =>
      entry(makeEnv({ id: name, name, tier, position }), []);
    const entries = [of("prod-uw2", "prod", 2), of("prod-ew1", "prod", 1), of("dev", "dev", 0)];
    const empty = { ...STACK, id: "empty", name: "empty" };
    const lines = matrixLines([STACK, empty], entries, ["dev", "staging", "prod"]);
    expect(lines.map((l) => [l.stack.id, l.index, l.of, ...l.cells.map((c) => c?.env.name)])).toEqual([
      ["stack-network", 0, 2, "dev", undefined, "prod-ew1"],
      ["stack-network", 1, 2, undefined, undefined, "prod-uw2"],
      ["empty", 0, 1, undefined, undefined, undefined],
    ]);
  });
  it("filters on state", () => {
    const e = entry(makeEnv(), [makeRun()]);
    expect(matchesState(e, "needs_you", "/env")).toBe(true);
    expect(matchesState(e, "failed", "/env")).toBe(false);
    expect(matchesState(e, "attention", "/env")).toBe(true);
    expect(matchesState(entry(makeEnv(), [makeRun({ state: "planning" })]), "running", "/env")).toBe(true);
    const pr = makeRun({ type: "proposed", triggered_by: "webhook", state: "planning" });
    expect(matchesState(entry(makeEnv(), [pr]), "running", "/env")).toBe(true);
  });
});

describe("a mocked plan blocking a real-input plan (UX review #2)", () => {
  const mocked = makeRun({ id: "run-mock", used_mocks: true, created_at: "2026-10-10T20:00:00Z" });
  it("says a real-input plan waits behind it, from the env's runs", () => {
    const queued = makeRun({ id: "run-real", state: "queued", created_at: "2026-10-10T21:00:00Z" });
    const item = attentionOf(entry(makeEnv(), [queued, mocked]), "/env");
    expect(item).toMatchObject({
      group: "blocked",
      reason: "A plan with real inputs is waiting behind it — discard this one",
      waitingRunId: "run-real",
      href: "/runs/run-mock?tab=plan",
    });
  });
  it("prefers the API's waiting_run_ids", () => {
    expect(waitingBehind({ ...mocked, waiting_run_ids: ["run-api"] }, [])).toBe("run-api");
  });
  it("keeps the gate's reason when nothing waits behind it", () => {
    const item = attentionOf(entry(makeEnv(), [mocked]), "/env");
    expect(item?.group).toBe("blocked");
    expect(item?.waitingRunId).toBeFalsy();
    expect(item?.reason).toMatch(/mocked inputs/);
  });
  it("does not take a pull request's plan or a drift check for a real-input plan", () => {
    const pr = makeRun({
      id: "run-pr",
      type: "proposed",
      state: "queued",
      created_at: "2026-10-10T21:00:00Z",
    });
    const real = makeRun({ id: "run-real", state: "queued", created_at: "2026-10-10T22:00:00Z" });
    const api = { ...mocked, waiting_run_ids: ["run-pr"] };
    expect(waitingBehind(mocked, [pr, mocked])).toBeNull();
    expect(waitingBehind(api, [pr, api])).toBeNull();
    expect(attentionOf(entry(makeEnv(), [pr, api]), "/env")?.reason).toMatch(/mocked inputs/);
    expect(waitingBehind({ ...mocked, waiting_run_ids: ["run-pr", "run-real"] }, [real, pr])).toBe(
      "run-real",
    );
  });
  it("ignores an older queued run", () => {
    const older = makeRun({ id: "run-old", state: "queued", created_at: "2026-10-10T19:00:00Z" });
    expect(waitingBehind(mocked, [older, mocked])).toBeNull();
  });
});

describe("failureReason", () => {
  it("never shows a raw machine code", () => {
    const run = makeRun({ state: "failed", error: "missing_upstream_output:demo-network/dev:network_name" });
    expect(failureReason(run)).toBe("Output network_name is missing on demo-network/dev");
  });
});
