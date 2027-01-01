import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LogChunk } from "@/api/types";
import { ADMIN, ALICE, BOB, TIERS, makeEnv, makeRun } from "./__fixtures__/factories";
import { downstreamOf } from "./cascade";
import { driftCheckText, severity, summarizeEnv } from "./envSummary";
import { buildLogModel } from "./logModel";
import { fourEyesOf, runRights, whoMayConfirm } from "./permissions";
import { buildSegments, runTimeline } from "./phases";
import {
  accountedLines,
  countsFromSummary,
  groupByAction,
  outputMatches,
  parsePlan,
  resourceMatches,
} from "./planParse";
import { formatCounts, outcomeOf } from "./runOutcome";
import { age, formatDuration, isoLocal, relative } from "./time";

const prodTier = TIERS[2];

describe("runOutcome", () => {
  it("tells applied from no changes (gap 4)", () => {
    expect(outcomeOf(makeRun({ state: "finished", confirmed_at: "2026-10-10T20:01:00Z" }))).toBe("applied");
    expect(outcomeOf(makeRun({ state: "finished", plan_summary: { add: 0, change: 0, destroy: 0 } }))).toBe(
      "no_changes",
    );
  });
  it("names the other outcomes", () => {
    expect(outcomeOf(makeRun({ state: "finished", type: "proposed" }))).toBe("planned");
    expect(outcomeOf(makeRun({ state: "finished", type: "destroy", confirmed_at: "x" }))).toBe("destroyed");
    expect(outcomeOf(makeRun({ state: "failed", confirmed_at: "x" }))).toBe("failed_during_apply");
    expect(outcomeOf(makeRun({ state: "failed" }))).toBe("failed");
    // A stopped mutating command is never confirmed, yet may have changed the state (SPECS §4.1).
    expect(outcomeOf(makeRun({ state: "failed", type: "command", error: "canceled_during_apply" }))).toBe(
      "failed_during_apply",
    );
    expect(outcomeOf(makeRun({ state: "planning" }))).toBeNull();
  });
  it("formats counts with a true minus", () => {
    expect(formatCounts({ add: 4, change: 0, destroy: 1 })).toBe("+4 ~0 −1");
  });
});

describe("phases", () => {
  const statuses = (r: ReturnType<typeof makeRun>) => buildSegments(r).map((s) => `${s.key}:${s.status}`);

  it("never shows a finished run as active (the v1 spinner bug)", () => {
    const done = buildSegments(makeRun({ state: "finished", confirmed_at: "x" }));
    expect(done.every((s) => s.status === "done")).toBe(true);
  });
  it("marks decision and apply as not needed on an empty plan", () => {
    const r = makeRun({ state: "finished", plan_summary: { add: 0, change: 0, destroy: 0 } });
    expect(statuses(r)).toEqual(["prepare:done", "plan:done", "decision:not_needed", "apply:not_needed"]);
  });
  it("waits at the decision when unconfirmed", () => {
    expect(statuses(makeRun())).toEqual(["prepare:done", "plan:done", "decision:waiting", "apply:pending"]);
  });
  it("shows where a run failed: an after_plan check", () => {
    const r = makeRun({
      state: "failed",
      plan_summary: null,
      error: "after_plan",
      check_results: { results: [{ name: "policy", status: "fail", stage: "after_plan" }] },
    });
    expect(statuses(r)).toEqual([
      "prepare:done",
      "plan:done",
      "check:failed",
      "decision:not_run",
      "apply:not_run",
    ]);
  });
  it("shows a failure during apply on the apply segment", () => {
    const r = makeRun({ state: "failed", confirmed_at: "x" });
    expect(statuses(r).at(-1)).toBe("apply:failed");
  });
  it("stops a discarded run at the decision", () => {
    const seg = buildSegments(makeRun({ state: "discarded" }));
    expect(seg.find((s) => s.key === "decision")).toMatchObject({ status: "not_run", meta: "discarded" });
  });
  it("has no decision for proposed runs and a run segment for commands", () => {
    expect(buildSegments(makeRun({ type: "proposed", state: "planning" })).map((s) => s.key)).toEqual([
      "prepare",
      "plan",
    ]);
    expect(buildSegments(makeRun({ type: "command", state: "running" })).map((s) => s.key)).toEqual([
      "prepare",
      "run",
    ]);
  });
  it("shows durations only on segments that ran", () => {
    const seg = buildSegments(makeRun({ state: "queued", plan_summary: null }), {
      planning: 14,
      applying: 3,
    });
    expect(seg.every((s) => s.meta === undefined)).toBe(true);
  });
  it("puts durations and counts in the metadata", () => {
    const seg = buildSegments(makeRun(), { planning: 14 });
    expect(seg.find((s) => s.key === "plan")?.meta).toBe("14s · +1 ~1 −1");
    const auto = buildSegments(makeRun({ state: "applying", confirmed_at: "x" }));
    expect(auto.find((s) => s.key === "decision")?.meta).toBe("auto");
  });
});

describe("envSummary (DESIGN §2.3)", () => {
  const env = makeEnv();
  it("keeps a pending decision visible behind a newer canceled run (audit C1)", () => {
    const pending = makeRun({ id: "r1", state: "unconfirmed", created_at: "2026-10-10T20:00:00Z" });
    const canceled = makeRun({ id: "r2", state: "canceled", created_at: "2026-10-10T20:05:00Z" });
    const s = summarizeEnv(env, [canceled, pending]);
    expect(s.primary?.id).toBe("r1");
    expect(s.active).toBe(true);
  });
  it("prefers the run holding the env over a queued one behind it", () => {
    const pending = makeRun({
      id: "held",
      state: "unconfirmed",
      used_mocks: true,
      created_at: "2026-10-10T20:00:00Z",
    });
    const queued = makeRun({ id: "q", state: "queued", created_at: "2026-10-10T20:05:00Z" });
    const s = summarizeEnv(env, [queued, pending]);
    expect(s.primary?.id).toBe("held");
    expect(s.modifiers.mocked).toBe(true);
  });
  it("ignores PR plans and drift checks once idle", () => {
    const applied = makeRun({
      id: "a",
      state: "finished",
      confirmed_at: "x",
      created_at: "2026-10-10T19:00:00Z",
    });
    const pr = makeRun({ id: "p", type: "proposed", state: "failed", created_at: "2026-10-10T20:00:00Z" });
    const drift = makeRun({
      id: "d",
      type: "proposed",
      triggered_by: "schedule",
      state: "finished",
      created_at: "2026-10-10T21:00:00Z",
    });
    const s = summarizeEnv(makeEnv({ drift_status: "drifted" }), [drift, pr, applied]);
    expect(s.primary?.id).toBe("a");
    expect(s.outcome).toBe("applied");
    expect(s.modifiers.drift).toBe("drifted");
    expect(s.modifiers.outOfBand).toBe(false);
    expect(s.deployedSha).toBe("2af0351c9e");
  });
  it("marks a state changed outside Stackd (SPECS §19.7)", () => {
    const change = {
      detected_at: "2026-11-20T10:00:00Z",
      run_id: null,
      expected_serial: 1,
      expected_lineage: "l",
      observed_serial: 2,
      observed_lineage: "l",
    };
    const s = summarizeEnv(makeEnv({ out_of_band_change: change }), []);
    expect(s.modifiers.outOfBand).toBe(true);
    expect(severity(s)).toBe(2);
  });
  it("keeps a failure visible while a drift check or a PR plan is queued or running", () => {
    const failed = makeRun({ id: "f", state: "failed", created_at: "2026-10-10T19:00:00Z" });
    const planOnly = { type: "proposed", created_at: "2026-10-10T20:00:00Z" } as const;
    for (const state of ["queued", "planning"] as const) {
      const drift = makeRun({ ...planOnly, state, triggered_by: "schedule" });
      const s = summarizeEnv(env, [drift, failed]);
      expect([s.primary?.id, s.outcome, s.active, s.modifiers.pr]).toEqual(["f", "failed", false, false]);
      const pr = summarizeEnv(env, [makeRun({ ...planOnly, state, triggered_by: "webhook" }), failed]);
      expect([pr.primary?.id, pr.outcome, pr.active, pr.modifiers.pr]).toEqual(["f", "failed", false, true]);
    }
  });
  it("shows a tracked run queued behind a drift check as the active one", () => {
    const drift = makeRun({ type: "proposed", triggered_by: "schedule", state: "planning" });
    const queued = makeRun({ id: "q", state: "queued", created_at: "2026-10-10T20:05:00Z" });
    const s = summarizeEnv(env, [queued, drift]);
    expect([s.primary?.id, s.active]).toEqual(["q", true]);
  });
  it("marks an active PR run and stale envs", () => {
    const s = summarizeEnv(makeEnv({ stale: true }), [makeRun({ type: "proposed", state: "planning" })]);
    expect(s.modifiers.pr).toBe(true);
    expect(s.modifiers.stale).toEqual({ commitsAhead: null, affectsProjectRoot: null });
  });
  it("sorts the worst first", () => {
    const waiting = summarizeEnv(env, [makeRun()]);
    const fine = summarizeEnv(env, [makeRun({ state: "finished", confirmed_at: "x" })]);
    const never = summarizeEnv(env, []);
    expect([never, fine, waiting].sort((a, b) => severity(a) - severity(b))).toEqual([waiting, fine, never]);
  });
  it("never reads an unchecked env as free of drift", () => {
    // The scheduler stamps the check time on an env with nothing applied yet, status left unknown.
    const at = "2026-01-01T00:00:00Z";
    expect(driftCheckText(makeEnv({ drift_status: "unknown", last_drift_checked_at: at }))).toEqual({
      text: "Drift not checked yet",
      checkedAt: null,
    });
    expect(driftCheckText(makeEnv({ drift_status: "in_sync", last_drift_checked_at: at }))).toEqual({
      text: "No drift detected",
      checkedAt: at,
    });
    expect(driftCheckText(makeEnv({ drift_check_enabled: false })).text).toBe("Drift detection off");
  });
});

describe("permissions (mirrors the API gates)", () => {
  const prodEnv = makeEnv();
  const run = makeRun(); // triggered manually by bob on a four-eyes tier

  it("refuses bob twice, with the API's wording", () => {
    const r = runRights(run, prodEnv, prodTier, BOB);
    expect(r.confirm.visible).toBe(true);
    expect(r.confirm.reasons).toEqual([
      "approver role required",
      "you triggered this run; four-eyes requires someone else to confirm",
    ]);
    expect(r.discard.reasons).toEqual([]);
    expect(r.needsYou).toBe(false);
  });
  it("points each refusal at the guide section that explains its first gate", () => {
    // bob: his own rights first (role), even though four-eyes also blocks him.
    expect(runRights(run, prodEnv, prodTier, BOB).confirm.help).toBe("canApply");
    // alice on bob's mocked run: nothing about her, the mock gate blocks everyone.
    expect(runRights(makeRun({ used_mocks: true }), prodEnv, prodTier, ALICE).confirm.help).toBe("mocks");
    // alice on her own run: four-eyes is the only gate.
    const own = makeRun({ trigger_user_id: ALICE.id });
    expect(runRights(own, prodEnv, prodTier, ALICE).confirm.help).toBe("fourEyes");
    // Allowed: no link.
    expect(runRights(run, prodEnv, prodTier, ALICE).confirm.help).toBeUndefined();
    expect(runRights(run, prodEnv, prodTier, BOB).discard.help).toBeUndefined();
  });
  it("stopping a plan is a request to the worker, open to a writer", () => {
    const planning = makeRun({ state: "planning" });
    const r = runRights(planning, prodEnv, prodTier, BOB);
    expect(r.cancel.visible).toBe(true);
    expect(r.cancelKind).toBe("stop");
    expect(r.cancel.reasons).toEqual([]);
  });
  it("stopping an apply needs the right to apply — not the confirmation-only gates", () => {
    const applying = makeRun({ state: "applying", used_mocks: true });
    const bob = runRights(applying, prodEnv, prodTier, BOB);
    expect(bob.cancelKind).toBe("stop_apply");
    expect(bob.cancel.reasons).toEqual(["approver role required"]);
    // alice triggered nothing here, and mocks/four-eyes don't matter once it is running
    expect(
      runRights({ ...applying, trigger_user_id: "user-alice" }, prodEnv, prodTier, ALICE).cancel.reasons,
    ).toEqual([]);
  });
  it("a mutating command run holds apply credentials, a read-only one doesn't", () => {
    const mk = (name: string) => makeRun({ type: "command", state: "running", command: { name, args: [] } });
    expect(runRights(mk("state rm"), prodEnv, prodTier, ALICE).cancelKind).toBe("stop_apply");
    expect(runRights(mk("state list"), prodEnv, prodTier, ALICE).cancelKind).toBe("stop");
  });
  it("a queued or confirmed run is canceled at once", () => {
    for (const state of ["queued", "confirmed", "unconfirmed"] as const) {
      const r = runRights(makeRun({ state }), prodEnv, prodTier, ALICE);
      expect(r.cancel.visible).toBe(true);
      expect(r.cancelKind).toBe("cancel");
    }
    expect(runRights(makeRun({ state: "finished" }), prodEnv, prodTier, ALICE).cancel.visible).toBe(false);
  });
  it("lets alice confirm: needs you, with friction", () => {
    const r = runRights(run, prodEnv, prodTier, ALICE);
    expect(r.confirm.reasons).toEqual([]);
    expect(r.needsYou).toBe(true);
    expect(r.highRisk).toBe(true);
    expect(whoMayConfirm(run, prodEnv, r, "bob@dev.local")).toBe(
      "an approver with tier prod other than bob@dev.local",
    );
  });
  it("blocks everyone on a mocked run unless the env allows it", () => {
    const mocked = makeRun({ used_mocks: true });
    const r = runRights(mocked, prodEnv, prodTier, ADMIN);
    expect(r.blockedForAll).toHaveLength(1);
    expect(r.needsYou).toBe(false);
    expect(whoMayConfirm(mocked, prodEnv, r)).toBeNull();
    expect(runRights(mocked, makeEnv({ allow_mock_apply: true }), prodTier, ADMIN).confirm.reasons).toEqual(
      [],
    );
  });
  it("holds a rollout's creator to four-eyes on its member runs, as the API does", () => {
    const member = makeRun({ triggered_by: "rollout", trigger_user_id: ALICE.id });
    expect(fourEyesOf(member, prodEnv, prodTier).triggererId).toBe(ALICE.id);
    const r = runRights(member, prodEnv, prodTier, ALICE);
    expect(r.confirm.reasons).toEqual(["you triggered this run; four-eyes requires someone else to confirm"]);
    expect(r.needsYou).toBe(false);
    // a run with no human at its origin has no triggerer to oppose
    const cascaded = makeRun({ triggered_by: "dependency", trigger_user_id: null });
    expect(runRights(cascaded, prodEnv, prodTier, ALICE).confirm.reasons).toEqual([]);
  });
  it("fails closed on a tier missing from the catalog", () => {
    const fe = fourEyesOf(run, makeEnv({ tier: "ghost" }), undefined);
    expect(fe.required).toBe(true);
  });
  it("requires the destroy right, and adds friction even off four-eyes tiers", () => {
    const destroy = makeRun({ type: "destroy" });
    const staging = makeEnv({ tier: "staging" });
    const r = runRights(destroy, staging, TIERS[1], ALICE);
    expect(r.confirm.reasons).toEqual(["destroy permission required"]);
    expect(r.highRisk).toBe(true);
  });
  it("only offers actions that fit the state", () => {
    const r = runRights(makeRun({ state: "finished", confirmed_at: "x" }), prodEnv, prodTier, ALICE);
    expect([r.confirm.visible, r.discard.visible, r.cancel.visible, r.replan.visible]).toEqual([
      false,
      false,
      false,
      true,
    ]);
    expect(runRights(makeRun({ state: "queued" }), prodEnv, prodTier, ALICE).cancel.visible).toBe(true);
  });
});

describe("planParse", () => {
  const fixture = readFileSync(resolve(process.cwd(), "src/lib/__fixtures__/plan-mixed.txt"), "utf8")
    .replace(/\n$/, "")
    .split("\n");

  it("parses the seeded mixed plan, destroys first", () => {
    const p = parsePlan(fixture);
    expect(p.resources.map((r) => `${r.action} ${r.address}`)).toEqual([
      "destroy terraform_data.nat_gateway",
      "create terraform_data.subnet_db",
      "update terraform_data.subnet_public",
    ]);
    expect(p.resources[0].notes).toEqual(["# (because terraform_data.nat_gateway is not in configuration)"]);
    expect(p.resources[2].changedAttributes).toEqual(["input", "output"]);
    expect(p.summary).toBe("Plan: 1 to add, 1 to change, 1 to destroy.");
    expect(p.outputs[0]).toBe("Changes to Outputs:");
    expect(groupByAction(p).map((g) => g.action)).toEqual(["destroy", "create", "update"]);
  });
  it("never drops a line", () => {
    const p = parsePlan(fixture);
    expect(accountedLines(p)).toBe(fixture.length);
    expect(p.unparsed).toEqual([]);
  });
  it("detects tag-only updates and forced replacements", () => {
    const p = parsePlan([
      "  # aws_s3_bucket.logs will be updated in-place",
      '  ~ resource "aws_s3_bucket" "logs" {',
      "      ~ tags     = {",
      '          ~ "owner" = "a" -> "b"',
      "        }",
      "      ~ tags_all = {",
      "        }",
      "    }",
      "",
      "  # aws_instance.web must be replaced",
      '-/+ resource "aws_instance" "web" {',
      '      ~ ami = "ami-1" -> "ami-2" # forces replacement',
      "    }",
    ]);
    expect(p.resources[0]).toMatchObject({ action: "update", tagOnly: true });
    // The replace opener starts at column 0 ("-/+ resource"), not the two-space indent: still parsed.
    expect(p.resources[1]).toMatchObject({ action: "replace", forcesReplacement: ["ami"] });
    expect(p.resources[1].body).toHaveLength(3);
    expect(p.unparsed).toEqual([]);
    expect(accountedLines(p)).toBe(13);
  });
  it("counts a plan from its printed summary (a run without plan_summary)", () => {
    expect(countsFromSummary("Plan: 1 to add, 0 to change, 2 to destroy.")).toEqual({
      add: 1,
      change: 0,
      destroy: 2,
    });
    expect(countsFromSummary("Plan: 1 to import, 3 to add, 1 to change, 0 to destroy.")).toEqual({
      add: 3,
      change: 1,
      destroy: 0,
    });
    expect(countsFromSummary("No changes. Your infrastructure matches the configuration.")).toEqual({
      add: 0,
      change: 0,
      destroy: 0,
    });
    expect(countsFromSummary(null)).toBeNull();
  });
  it("searches attribute values and output names, not only addresses", () => {
    const p = parsePlan(fixture);
    const hits = (q: string) => p.resources.filter((r) => resourceMatches(r, q)).map((r) => r.address);
    expect(hits("subnet_db")).toEqual(["terraform_data.subnet_db"]);
    // A value printed in a resource body.
    const body = p.resources[1].body.find((l) => l.includes("="))!;
    const value = body.split("=")[1].trim().replace(/"/g, "").slice(0, 6);
    expect(hits(value)).toContain("terraform_data.subnet_db");
    const outputName = p.outputs
      .slice(1)
      .find((l) => /^\s+[-+~]/.test(l))!
      .trim()
      .split(/\s+/)[1];
    expect(outputMatches(p, outputName)).toBeGreaterThan(0);
  });
  it("keeps what it does not understand", () => {
    const p = parsePlan(["Warning: something new", "  # x.y has changed", '  ~ resource "x" "y" {', "    }"]);
    expect(p.unparsed).toEqual(["Warning: something new"]);
    expect(p.resources[0].action).toBe("other");
  });
});

describe("runTimeline (waiting split from running)", () => {
  const t = (s: number) => new Date(Date.parse("2026-10-10T20:00:00Z") + s * 1000).toISOString();
  it("says a queued run is queued, never started", () => {
    const run = makeRun({ state: "queued", claimed_at: null, created_at: t(0) });
    expect(runTimeline(run, {}, Date.parse(t(49)))).toEqual(["Queued 49s ago"]);
  });
  it("splits plan, human wait and apply", () => {
    const run = makeRun({
      state: "finished",
      created_at: t(0),
      claimed_at: t(1),
      confirmed_at: t(1 + 2 + 9000),
      confirmed_by_user_id: "user-alice",
      finished_at: t(9010),
    });
    expect(runTimeline(run, { planning: 1, preparing: 1, applying: 1 }, Date.parse(t(9999)))).toEqual([
      "planned in 2s",
      "waited 2h 30m for a decision",
      "applied in 1s",
    ]);
  });
  it("counts the wait of a pending decision and the queue time behind another run", () => {
    const run = makeRun({ state: "unconfirmed", created_at: t(0), claimed_at: t(120) });
    expect(runTimeline(run, { planning: 3 }, Date.parse(t(120 + 3 + 600)))).toEqual([
      "queued 2m 00s",
      "planned in 3s",
      "waiting 10m 00s for a decision",
    ]);
  });
  it("does not count an auto-confirm as a human wait", () => {
    const run = makeRun({
      state: "finished",
      created_at: t(0),
      claimed_at: t(1),
      confirmed_at: t(60),
      confirmed_by_user_id: null,
      finished_at: t(62),
    });
    expect(runTimeline(run, { planning: 1, applying: 2 })).toEqual(["planned in 1s", "applied in 2s"]);
  });
});

describe("logModel", () => {
  const chunk = (
    phase: string,
    seq: number,
    section: string | null,
    msgs: string[],
    t = "20:00:00",
  ): LogChunk => ({
    phase,
    seq,
    section,
    lines: msgs.map((msg) => ({ t, msg })),
  });

  it("orders by lifecycle, not by phase name (audit C3)", () => {
    const m = buildLogModel([
      chunk("checking", 0, "hook:policy", ["DENY x"]),
      chunk("planning", 1, null, ["b"], "20:00:09"),
      chunk("planning", 0, null, ["a"], "20:00:01"),
    ]);
    expect(m.lines.map((l) => l.msg)).toEqual(["a", "b", "DENY x"]);
    expect(m.sections.map((s) => s.title)).toEqual(["Init & plan", "Hook · policy"]);
    expect(m.lines.map((l) => l.id)).toEqual(["planning.1", "planning.2", "checking.1"]);
    expect(m.durations.planning).toBe(8);
    expect(m.cursor).toEqual({ planning: 1, checking: 0 });
  });
  it("finds the first error", () => {
    const m = buildLogModel([
      chunk("planning", 0, null, ["ok", "│ Error: Reference to undeclared input variable"]),
    ]);
    expect(m.firstError).toBe(1);
    expect(m.sections[0].hasError).toBe(true);
  });
  it("extracts the plan section in order", () => {
    expect(
      buildLogModel([
        chunk("planning", 3, "plan", ["second"]),
        chunk("planning", 1, null, ["init"]),
        chunk("planning", 2, "plan", ["first"]),
      ]).plan,
    ).toEqual(["first", "second"]);
  });
});

describe("cascade", () => {
  const edges = [
    {
      id: "e1",
      upstream: "net-prod",
      downstream: "app-prod",
      policy: "on_output_change",
      references: 1,
      has_mock: true,
    },
    {
      id: "e2",
      upstream: "app-prod",
      downstream: "dns-prod",
      policy: "always",
      references: 1,
      has_mock: false,
    },
    {
      id: "e3",
      upstream: "net-prod",
      downstream: "audit-prod",
      policy: "never",
      references: 1,
      has_mock: false,
    },
  ];
  it("walks downstream, propagating uncertainty and skipping `never`", () => {
    expect(downstreamOf("net-prod", edges).map((s) => [s.envId, s.likelihood, s.depth])).toEqual([
      ["app-prod", "plans_if_outputs_change", 1],
      ["dns-prod", "plans_if_outputs_change", 2],
    ]);
    expect(downstreamOf("app-prod", edges)[0].likelihood).toBe("will_plan");
  });
});

describe("time", () => {
  const now = new Date("2026-10-10T20:00:00");
  it("formats relative, age, durations and ISO", () => {
    expect(relative(new Date("2026-10-10T19:48:00"), now)).toBe("12m ago");
    expect(relative(new Date("2026-10-08T19:48:00"), now)).toBe("2026-10-08 19:48");
    expect(age(new Date("2026-10-10T17:00:00"), now)).toBe("3h");
    expect(formatDuration(65)).toBe("1m 05s");
    expect(isoLocal(new Date("2026-01-02T03:04:00"))).toBe("2026-01-02 03:04");
  });
});
