import { ApiError } from "@/api/client";
import type { LaunchMode, LaunchState, PoolLaunchConfig, PoolTools, Tool, WorkerPool } from "@/api/types";

// A pool's launch configuration (SPECS §7.6): the form's editable shape, the create and PATCH
// payloads, and a client-side validation mirroring the API's (app/workers/schemas.py,
// app/workers/wakeup.py) so a mistake shows under its field before saving — and the API's 422
// field errors, located by `errors[].loc`, under the same fields after.

// Exact releases only: a series (`1.12`) names no binary to install.
export const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
// Sent as a header: printable ASCII, no space.
const API_KEY = /^[\x21-\x7e]{1,1024}$/;
export const MAX_LAUNCHES_MIN = 1;
export const MAX_LAUNCHES_MAX = 100;
export const DEFAULT_MAX_LAUNCHES = 5;
export const TOOLS: { tool: Tool; label: string }[] = [
  { tool: "opentofu", label: "OpenTofu" },
  { tool: "terraform", label: "Terraform" },
];

/** What the save does with the write-only key: keep the stored one, set a new one, or clear it. */
export type KeyAction = "keep" | "set" | "clear";

export interface LaunchForm {
  mode: LaunchMode;
  wakeupUrl: string;
  keyAction: KeyAction;
  /** The new key, typed by the user — never a stored value (the API returns none). */
  key: string;
  maxLaunches: string;
  /** Comma- or space-separated versions, per tool. */
  versions: Record<Tool, string>;
}

/** Field key → message. Keys: `wakeup_url`, `wakeup_api_key`, `max_launches`, `tools`, `tools.<tool>`. */
export type FormErrors = Record<string, string>;

export function launchFormFrom(pool: WorkerPool | null): LaunchForm {
  return {
    mode: pool?.launch_mode ?? "manual",
    wakeupUrl: pool?.wakeup_url ?? "",
    keyAction: pool?.wakeup_api_key_set ? "keep" : "set",
    key: "",
    maxLaunches: String(pool?.max_launches ?? DEFAULT_MAX_LAUNCHES),
    versions: {
      opentofu: (pool?.tools?.opentofu ?? []).join(", "),
      terraform: (pool?.tools?.terraform ?? []).join(", "),
    },
  };
}

export function parseVersions(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))];
}

export function toolsOf(form: LaunchForm): PoolTools | null {
  const tools: PoolTools = {};
  for (const { tool } of TOOLS) {
    const versions = parseVersions(form.versions[tool]);
    if (versions.length) tools[tool] = versions;
  }
  return Object.keys(tools).length ? tools : null;
}

function urlError(value: string, production: boolean): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Not an absolute URL (https://…).";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    return "Use http or https (https in production).";
  if (production && url.protocol !== "https:") return "Use https: this API runs in production.";
  if (!url.hostname) return "The URL needs a host.";
  if (url.username || url.password) return "No credentials in the URL: the key goes in its own field.";
  if (url.search || url.hash || value.includes("?") || value.includes("#"))
    return "No query string or fragment: Stackd appends /launches/{id} and /probe to it.";
  return null;
}

/** Whether a key will be stored once this form is saved. */
function keyAfterSave(form: LaunchForm, keySet: boolean): boolean {
  if (form.keyAction === "set") return form.key !== "";
  if (form.keyAction === "clear") return false;
  return keySet;
}

// The fields below the mode are shown, checked and sent for an on-demand pool only: switching a pool
// to manual keeps its stored settings (and the key, unless removed) for a switch back.

/** `production`: the API runs with STACKD_ENV=production (`/health` `env`), where a wake-up URL is https. */
export function validateLaunchForm(
  form: LaunchForm,
  ctx: { keySet: boolean; production?: boolean },
): FormErrors {
  const errors: FormErrors = {};
  if (form.mode !== "on_demand") return errors;
  const url = form.wakeupUrl.trim();
  const urlProblem = url ? urlError(url, !!ctx.production) : "Required for an on-demand pool.";
  if (urlProblem) errors.wakeup_url = urlProblem;

  if (form.keyAction === "set" && form.key !== "" && !API_KEY.test(form.key))
    errors.wakeup_api_key = "1 to 1024 printable ASCII characters, no spaces.";
  else if (!keyAfterSave(form, ctx.keySet))
    errors.wakeup_api_key =
      form.keyAction === "clear" ? "An on-demand pool needs its key." : "Required for an on-demand pool.";

  const max = Number(form.maxLaunches);
  if (!form.maxLaunches.trim() || !Number.isInteger(max) || max < MAX_LAUNCHES_MIN || max > MAX_LAUNCHES_MAX)
    errors.max_launches = `A whole number, ${MAX_LAUNCHES_MIN} to ${MAX_LAUNCHES_MAX}.`;

  for (const { tool } of TOOLS) {
    const bad = parseVersions(form.versions[tool]).filter((v) => !EXACT_VERSION.test(v));
    if (bad.length)
      errors[`tools.${tool}`] = `${bad.join(", ")}: not an exact MAJOR.MINOR.PATCH version (e.g. 1.12.2).`;
  }
  if (!toolsOf(form)) errors.tools = "List at least one version: a launched worker installs only these.";
  return errors;
}

/** The launch fields of a new pool (`POST /worker-pools`). */
export function createPayload(form: LaunchForm): PoolLaunchConfig {
  if (form.mode !== "on_demand") return { launch_mode: "manual" };
  return {
    launch_mode: "on_demand",
    wakeup_url: form.wakeupUrl.trim(),
    wakeup_api_key: form.key,
    max_launches: Number(form.maxLaunches),
    tools: toolsOf(form),
  };
}

/** Only what changed (`PATCH /worker-pools/{id}`): a field left out is kept, the key included. */
export function updatePayload(form: LaunchForm, pool: WorkerPool): PoolLaunchConfig {
  const body: PoolLaunchConfig = {};
  if (form.mode !== pool.launch_mode) body.launch_mode = form.mode;
  if (form.mode === "on_demand") {
    const url = form.wakeupUrl.trim() || null;
    if (url !== pool.wakeup_url) body.wakeup_url = url;
    const max = Number(form.maxLaunches);
    if (max !== pool.max_launches) body.max_launches = max;
    const tools = toolsOf(form);
    if (JSON.stringify(tools) !== JSON.stringify(normalizedTools(pool.tools))) body.tools = tools;
    if (form.keyAction === "set" && form.key) body.wakeup_api_key = form.key;
  }
  if (form.keyAction === "clear" && pool.wakeup_api_key_set) body.wakeup_api_key = null;
  return body;
}

const FIELDS = new Set(["wakeup_url", "wakeup_api_key", "max_launches", "tools"]);

/**
 * A 422's field errors located on a launch field (`errors[].loc` = `["body", field, …]`), keyed as
 * `FormErrors`, to show under that field; the rest (another field, no `loc`, another status) stay
 * for the banner.
 */
export function serverFieldErrors(error: unknown): { fields: FormErrors; rest: boolean } {
  const fields: FormErrors = {};
  if (!(error instanceof ApiError) || error.status !== 422 || !error.errors?.length)
    return { fields, rest: !!error };
  let rest = false;
  for (const e of error.errors) {
    const field = e.loc[0] === "body" ? String(e.loc[1] ?? "") : "";
    if (FIELDS.has(field)) fields[field] ??= e.msg.replace(/^Value error, /, "");
    else rest = true;
  }
  return { fields, rest };
}

function normalizedTools(tools: PoolTools | null): PoolTools | null {
  const out: PoolTools = {};
  for (const { tool } of TOOLS) if (tools?.[tool]?.length) out[tool] = tools[tool];
  return Object.keys(out).length ? out : null;
}

export const LAUNCH_STATE: Record<
  LaunchState,
  { label: string; glyph: string; tone: "queued" | "running" | "neutral" | "failed"; help: string }
> = {
  pending: {
    label: "pending",
    glyph: "○",
    tone: "queued",
    help: "Waiting for the launcher to start a task.",
  },
  launched: {
    label: "launched",
    glyph: "◐",
    tone: "running",
    help: "The task started; its worker has not registered yet.",
  },
  registered: {
    label: "registered",
    glyph: "◐",
    tone: "running",
    help: "Its worker registered and takes one job.",
  },
  // Not green: a finished launch says nothing about the job's outcome (green is a run's success).
  done: { label: "done", glyph: "■", tone: "neutral", help: "Its worker went offline after its job." },
  failed: { label: "failed", glyph: "✕", tone: "failed", help: "The launch failed: see its error." },
};
