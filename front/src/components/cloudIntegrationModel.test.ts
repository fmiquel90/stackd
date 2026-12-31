import { describe, expect, it } from "vitest";
import type { CloudIntegration } from "@/api/resources";
import {
  formFrom,
  inheritedProfiles,
  newRow,
  policyText,
  toPayload,
  untestedApplyRoles,
  validateCloudForm,
  type CloudForm,
} from "./cloudIntegrationModel";

const PLAN = "arn:aws:iam::123456789012:role/plan";
const APPLY = "arn:aws:iam::123456789012:role/apply";
const STATE = "arn:aws:iam::210987654321:role/tfstates-plan";
const STATE_APPLY = "arn:aws:iam::210987654321:role/tfstates-apply";

const CI: CloudIntegration = {
  id: "ci1",
  provider: "aws",
  plan_role_arn: PLAN,
  apply_role_arn: APPLY,
  region: null,
  session_duration: 1800,
  profiles: {
    "x-tfstates": { plan_role_arn: STATE, apply_role_arn: STATE_APPLY, region: null },
    "a-admin": { plan_role_arn: STATE, apply_role_arn: STATE_APPLY, region: "us-east-1" },
  },
  state_profile: "x-tfstates",
  warnings: [],
};

const ok = { backendProfile: false };

function valid(): CloudForm {
  return formFrom(CI);
}

describe("cloud integration form (SPECS §10, §10.6)", () => {
  it("round-trips the API object, profiles sorted, the state profile kept by name", () => {
    const form = formFrom(CI);
    expect(form.rows.map((r) => r.name)).toEqual(["a-admin", "x-tfstates"]);
    expect(form.rows.find((r) => r.id === form.stateRow)?.name).toBe("x-tfstates");
    expect(toPayload(form)).toEqual({
      provider: "aws",
      plan_role_arn: PLAN,
      apply_role_arn: APPLY,
      region: null,
      session_duration: 1800,
      profiles: CI.profiles,
      state_profile: "x-tfstates",
    });
  });

  it("follows a renamed state row and trims every value", () => {
    const form = formFrom(CI);
    const rows = form.rows.map((r) =>
      r.name === "x-tfstates" ? { ...r, name: " tfstates ", region: " " } : r,
    );
    const payload = toPayload({ ...form, rows, region: " eu-west-1 " });
    expect(payload.state_profile).toBe("tfstates");
    expect(payload.region).toBe("eu-west-1");
    expect(payload.profiles.tfstates.region).toBeNull();
  });

  it("starts empty with the default session duration", () => {
    const form = formFrom(null);
    expect(form.session_duration).toBe("3600");
    expect(form.rows).toEqual([]);
    expect(toPayload(form).state_profile).toBeNull();
    expect(Object.keys(validateCloudForm(form, ok)).sort()).toEqual(["apply_role_arn", "plan_role_arn"]);
  });

  it("makes the default roles optional next to a profile, but both or neither", () => {
    const none = { ...valid(), plan_role_arn: "", apply_role_arn: " " };
    expect(validateCloudForm(none, ok)).toEqual({});
    expect(toPayload(none)).toMatchObject({ plan_role_arn: null, apply_role_arn: null });
    expect(Object.keys(validateCloudForm({ ...none, plan_role_arn: PLAN }, ok))).toEqual(["apply_role_arn"]);
  });

  it("accepts a valid integration", () => {
    expect(validateCloudForm(valid(), ok)).toEqual({});
  });

  it.each([
    ["plan_role_arn", "arn:aws:iam::123:role/x"],
    ["plan_role_arn", "arn:aws:iam::123456789012:user/x"],
    ["apply_role_arn", ""],
    ["region", "Europe"],
    ["session_duration", "60"],
    ["session_duration", "1.5"],
  ] as const)("refuses %s = %j", (field, value) => {
    const errors = validateCloudForm({ ...valid(), [field]: value }, ok);
    expect(Object.keys(errors)).toEqual([field]);
  });

  it.each([
    ["", /Required/],
    ["default", /reserved/],
    ["bad name", /Letters/],
    ["-x", /Letters/],
    ["x".repeat(65), /Letters/],
    ["a-admin", /twice/],
  ])("refuses the profile name %j", (name, message) => {
    const form = valid();
    const row = { ...newRow(name), plan_role_arn: STATE, apply_role_arn: STATE_APPLY };
    const errors = validateCloudForm({ ...form, rows: [...form.rows, row] }, ok);
    expect(errors[`row:${row.id}:name`]).toMatch(message);
  });

  it("checks a profile's roles and region like the default ones", () => {
    const form = valid();
    const row = { ...newRow("p"), plan_role_arn: "nope", apply_role_arn: STATE_APPLY, region: "EU" };
    const errors = validateCloudForm({ ...form, rows: [...form.rows, row] }, ok);
    expect(Object.keys(errors).sort()).toEqual([`row:${row.id}:plan_role_arn`, `row:${row.id}:region`]);
  });

  it("caps the profiles at 50", () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({
      ...newRow(`p${i}`),
      plan_role_arn: STATE,
      apply_role_arn: STATE_APPLY,
    }));
    expect(validateCloudForm({ ...valid(), rows, stateRow: null }, ok).profiles).toMatch(/50/);
  });

  it("refuses a state profile when the env's backend config already names a profile", () => {
    expect(validateCloudForm(valid(), { backendProfile: true }).state).toMatch(/backend config/);
    expect(validateCloudForm({ ...valid(), stateRow: null }, { backendProfile: true })).toEqual({});
  });
});

describe("AWS setup helpers (SPECS §10.3)", () => {
  it("lists every apply role as untested, the state one flagged", () => {
    expect(untestedApplyRoles(CI)).toEqual([
      { target: "default", role_arn: APPLY, state_backend: false, inherited: false },
      { target: "a-admin", role_arn: STATE_APPLY, state_backend: false, inherited: false },
      { target: "x-tfstates", role_arn: STATE_APPLY, state_backend: true, inherited: false },
    ]);
  });

  it("adds the space's profiles the environment does not replace", () => {
    const own = { plan_role_arn: STATE, apply_role_arn: STATE_APPLY, region: null };
    const inherited = inheritedProfiles({ "a-admin": own, shared: own }, CI);
    expect(Object.keys(inherited)).toEqual(["shared"]);
    expect(untestedApplyRoles(null, inherited)).toEqual([
      { target: "shared", role_arn: STATE_APPLY, state_backend: false, inherited: true },
    ]);
    // No default role: nothing to list for it.
    const noDefault = { ...CI, plan_role_arn: null, apply_role_arn: null };
    expect(untestedApplyRoles(noDefault, inherited).map((r) => r.target)).toEqual([
      "a-admin",
      "shared",
      "x-tfstates",
    ]);
  });

  it("fills the filled placeholders only, JSON-escaped", () => {
    const policy = { Resource: ["arn:aws:s3:::<STATE_BUCKET>/<KEY_PREFIX>*", "<KMS_KEY_ARN>"] };
    expect(JSON.parse(policyText(policy))).toEqual(policy);
    const text = policyText(policy, {
      "<STATE_BUCKET>": " states ",
      "<KEY_PREFIX>": 'a"b/',
      "<KMS_KEY_ARN>": "  ",
    });
    expect(JSON.parse(text)).toEqual({ Resource: ['arn:aws:s3:::states/a"b/*', "<KMS_KEY_ARN>"] });
  });
});
