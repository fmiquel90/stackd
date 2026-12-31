import type { CloudIntegration, CloudIntegrationPut, CloudProfile, IamPolicy } from "@/api/resources";

// The cloud integration form (DESIGN §5.8, SPECS §10): its editable shape, the payload of the
// whole-object PUT, and a client-side validation that mirrors the API's (app/oidc/profiles.py) so
// a mistake is shown under its field before the request — the API's 422 is still shown as is.

export const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const ROLE_ARN = /^arn:aws[a-z-]*:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/;
export const REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/;
export const MAX_PROFILES = 50;
export const DEFAULT_SESSION_DURATION = 3600;
// AssumeRoleWithWebIdentity's own bounds for a session.
const MIN_SESSION = 900;
const MAX_SESSION = 43200;

/** One named profile (SPECS §10.6); `id` is local (a stable React key that survives a rename). */
export interface ProfileRow {
  id: number;
  name: string;
  plan_role_arn: string;
  apply_role_arn: string;
  /** "" when unset. */
  region: string;
}

export interface CloudForm {
  plan_role_arn: string;
  apply_role_arn: string;
  region: string;
  session_duration: string;
  rows: ProfileRow[];
  /** The row designated as the state backend identity (`state_profile`), if any. */
  stateRow: number | null;
}

/** Field key → message. Keys: the form's field names, `row:<id>:<field>`, `profiles`, `state`. */
export type FormErrors = Record<string, string>;

let lastId = 0;
export const newRow = (name = ""): ProfileRow => ({
  id: ++lastId,
  name,
  plan_role_arn: "",
  apply_role_arn: "",
  region: "",
});

export const sortedProfiles = (profiles: Record<string, CloudProfile>) =>
  Object.entries(profiles).sort(([a], [b]) => a.localeCompare(b));

export const rowsFrom = (profiles: Record<string, CloudProfile>): ProfileRow[] =>
  sortedProfiles(profiles).map(([name, p]) => ({
    ...newRow(name),
    plan_role_arn: p.plan_role_arn,
    apply_role_arn: p.apply_role_arn,
    region: p.region ?? "",
  }));

export const rowsPayload = (rows: ProfileRow[]): Record<string, CloudProfile> =>
  Object.fromEntries(
    rows.map((r) => [
      r.name.trim(),
      {
        plan_role_arn: r.plan_role_arn.trim(),
        apply_role_arn: r.apply_role_arn.trim(),
        region: r.region.trim() || null,
      },
    ]),
  );

export function formFrom(ci: CloudIntegration | null): CloudForm {
  const rows = rowsFrom(ci?.profiles ?? {});
  return {
    plan_role_arn: ci?.plan_role_arn ?? "",
    apply_role_arn: ci?.apply_role_arn ?? "",
    region: ci?.region ?? "",
    session_duration: String(ci?.session_duration ?? DEFAULT_SESSION_DURATION),
    rows,
    stateRow: rows.find((r) => r.name === ci?.state_profile)?.id ?? null,
  };
}

export function toPayload(form: CloudForm): CloudIntegrationPut {
  return {
    provider: "aws",
    plan_role_arn: form.plan_role_arn.trim() || null,
    apply_role_arn: form.apply_role_arn.trim() || null,
    region: form.region.trim() || null,
    session_duration: Number(form.session_duration),
    profiles: rowsPayload(form.rows),
    state_profile: form.rows.find((r) => r.id === form.stateRow)?.name.trim() ?? null,
  };
}

function roleError(value: string): string | null {
  const v = value.trim();
  if (!v) return "Required.";
  return ROLE_ARN.test(v) ? null : "Not an IAM role ARN (arn:aws:iam::<12-digit account>:role/<name>).";
}

function regionError(value: string): string | null {
  const v = value.trim();
  return !v || REGION.test(v) ? null : "Not an AWS region (e.g. eu-west-1).";
}

export function validateCloudForm(
  form: CloudForm,
  /** Whether the environment's inline backend config sets `profile` (SPECS §10.6). */
  ctx: { backendProfile: boolean },
): FormErrors {
  const errors: FormErrors = {};
  const put = (key: string, msg: string | null) => {
    if (msg) errors[key] = msg;
  };
  // The default roles go together, and are optional next to a named profile.
  const noDefault = !form.plan_role_arn.trim() && !form.apply_role_arn.trim() && form.rows.length > 0;
  if (!noDefault) {
    put("plan_role_arn", roleError(form.plan_role_arn));
    put("apply_role_arn", roleError(form.apply_role_arn));
  }
  put("region", regionError(form.region));
  const duration = Number(form.session_duration);
  if (!Number.isInteger(duration) || duration < MIN_SESSION || duration > MAX_SESSION)
    put("session_duration", `A whole number of seconds, ${MIN_SESSION} to ${MAX_SESSION}.`);

  Object.assign(errors, validateRows(form.rows));
  if (form.stateRow !== null && ctx.backendProfile)
    put(
      "state",
      "The environment's backend config already sets `profile`: remove it there, or use no state backend identity.",
    );
  return errors;
}

/** The rules of a set of named profiles, a space's or an environment's. */
export function validateRows(rows: ProfileRow[]): FormErrors {
  const errors: FormErrors = {};
  const put = (key: string, msg: string | null) => {
    if (msg) errors[key] = msg;
  };
  if (rows.length > MAX_PROFILES) put("profiles", `At most ${MAX_PROFILES} profiles.`);
  const names = rows.map((r) => r.name.trim());
  rows.forEach((r, i) => {
    const name = names[i];
    let nameError: string | null = null;
    if (!name) nameError = "Required.";
    else if (name === "default") nameError = "`default` is reserved: it is the default role.";
    else if (!PROFILE_NAME.test(name))
      nameError = "Letters, digits, '.', '_' or '-' (64 at most), starting with a letter or digit.";
    else if (names.indexOf(name) !== i) nameError = `${name} is listed twice.`;
    put(`row:${r.id}:name`, nameError);
    put(`row:${r.id}:plan_role_arn`, roleError(r.plan_role_arn));
    put(`row:${r.id}:apply_role_arn`, roleError(r.apply_role_arn));
    put(`row:${r.id}:region`, regionError(r.region));
  });
  return errors;
}

/** The space's profiles an environment uses as they are: those it does not redefine. */
export function inheritedProfiles(
  ofSpace: Record<string, CloudProfile>,
  ci: CloudIntegration | null,
): Record<string, CloudProfile> {
  return Object.fromEntries(Object.entries(ofSpace).filter(([name]) => !(name in (ci?.profiles ?? {}))));
}

/** The apply roles a test never assumes (SPECS §10.2): it would take an apply-phase token outside an apply job. */
export function untestedApplyRoles(
  ci: CloudIntegration | null,
  inherited: Record<string, CloudProfile> = {},
): { target: string; role_arn: string; state_backend: boolean; inherited: boolean }[] {
  return [
    ...(ci?.apply_role_arn
      ? [{ target: "default", role_arn: ci.apply_role_arn, state_backend: false, inherited: false }]
      : []),
    ...sortedProfiles({ ...inherited, ...ci?.profiles }).map(([name, p]) => ({
      target: name,
      role_arn: p.apply_role_arn,
      state_backend: name === ci?.state_profile,
      inherited: name in inherited,
    })),
  ];
}

/** The placeholders of the state role templates (SPECS §10.3) the panel lets you fill, in display order. */
export const STATE_PLACEHOLDERS = [
  { placeholder: "<STATE_BUCKET>", label: "State bucket", example: "my-tfstates" },
  { placeholder: "<KEY_PREFIX>", label: "Key prefix", example: "network/" },
  { placeholder: "<KMS_KEY_ARN>", label: "KMS key ARN (SSE-KMS only)", example: "arn:aws:kms:…" },
  {
    placeholder: "<LOCK_TABLE_ARN>",
    label: "Lock table ARN (legacy DynamoDB only)",
    example: "arn:aws:dynamodb:…",
  },
] as const;

/** A policy as the panel shows and copies it: indented JSON, each filled placeholder replaced (JSON-escaped). */
export function policyText(policy: IamPolicy, values: Record<string, string> = {}): string {
  let text = JSON.stringify(policy, null, 2);
  for (const [placeholder, value] of Object.entries(values)) {
    const v = value.trim();
    if (v) text = text.replaceAll(placeholder, JSON.stringify(v).slice(1, -1));
  }
  return text;
}
