import type { VariableKind } from "@/api/types";

// Client-side checks run before a form is sent, so a bad name is refused next to its field instead
// of failing a run later (a stack name with spaces in every URL, `TF_VAR_bad name!`). The API stays
// the authority: its 422 field errors are shown next to the same fields.

/** Names that end up in URLs and identifiers: the tier catalog's rule (lowercase, digits, dashes). */
export const SLUG = /^[a-z0-9][a-z0-9-]*$/;

/** Why `name` is not a valid stack / environment name, or null. */
export function slugError(name: string): string | null {
  const v = name.trim();
  if (!v) return null; // `required` covers the empty field
  if (v.length > 63) return "At most 63 characters.";
  if (SLUG.test(v)) return null;
  if (/[A-Z]/.test(v) && SLUG.test(v.toLowerCase())) return "Use lowercase letters only.";
  if (/\s/.test(v)) return "No spaces: use dashes, e.g. “my-stack”.";
  if (v.startsWith("-")) return "Start with a letter or a digit.";
  return "Lowercase letters, digits and dashes only.";
}

/** A URL git can clone: http(s), ssh, git, file, or scp-like `git@host:path`. */
export function repoUrlError(url: string): string | null {
  const v = url.trim();
  if (!v) return null;
  if (/^(https?|ssh|git|file):\/\/\S+$/.test(v)) return null;
  if (/^[\w.-]+@[\w.-]+:(?!\/\/)\S+$/.test(v)) return null;
  return "Not a repository URL: use https://…, ssh://…, git@host:org/repo.git or file://…";
}

/** A Terraform identifier: what `var.<name>` accepts. */
const TF_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Why `name` cannot be a variable of this kind, or null. */
export function variableNameError(kind: VariableKind, name: string): string | null {
  // The API's rule for every variable key, both kinds (422 otherwise).
  if (!name || TF_IDENTIFIER.test(name)) return null;
  if (/^[0-9-]/.test(name)) return "A variable name starts with a letter or an underscore.";
  return kind === "terraform"
    ? "Letters, digits, underscores and dashes only — it must match a variable block in your code."
    : "Letters, digits, underscores and dashes only (no spaces).";
}

/** Same rule as a Terraform variable: a dependency's input lands as `TF_VAR_<input>`. */
export const inputNameError = (name: string) => variableNameError("terraform", name);

const ALIASES: Record<string, string[]> = {
  prod: ["production", "prd", "live"],
  staging: ["stage", "stg", "preprod", "pre-prod"],
  dev: ["development", "develop"],
  test: ["testing", "qa"],
};

/**
 * The tier an environment name suggests, when the catalog has a tier of that name: "prod" → prod,
 * "prod-eu" → prod, "production" → prod (if there is a prod tier). Null when nothing matches —
 * never a guess at a tier that does not exist.
 */
export function tierFromName(name: string, tiers: { name: string }[]): string | null {
  const v = name.trim().toLowerCase();
  if (!v) return null;
  const names = tiers.map((t) => t.name);
  if (names.includes(v)) return v;
  const wordsOf = (t: string) => [t, ...(ALIASES[t] ?? [])];
  // The whole name first ("pre-prod" is staging), then its parts ("prod-eu" is prod).
  const whole = names.find((t) => wordsOf(t).includes(v));
  if (whole) return whole;
  const parts = v.split(/[-_.]/);
  return names.find((t) => parts.some((p) => wordsOf(t).includes(p))) ?? null;
}
