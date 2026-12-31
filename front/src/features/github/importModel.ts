import type { ImportedStack } from "@/api/resources";
import type { DetectedStack } from "@/api/types";
import { slugError } from "@/features/stacks/validation";

// The review of what a repository holds (DESIGN §5.12): what the person ticked, renamed and
// classified, and the request it makes. Pure, so the rules are tested without a screen.

/** The API takes 100 stacks at a time. */
export const MAX_STACKS = 100;

export interface Choice {
  selected: boolean;
  name: string;
  /** Environment name → tier; "" = this environment is not imported. */
  tiers: Record<string, string>;
}

export type Choices = Record<string, Choice>; // keyed by project_root

/** Nothing ticked: a repository can hold a hundred stacks, and a pilot starts with a few. */
export function initialChoices(found: DetectedStack[]): Choices {
  return Object.fromEntries(
    found.map((s) => [
      s.project_root,
      {
        selected: false,
        name: s.name,
        tiers: Object.fromEntries(s.environments.map((e) => [e.name, e.tier ?? ""])),
      },
    ]),
  );
}

export const selectable = (s: DetectedStack) => !s.existing_stack;

export function matches(s: DetectedStack, text: string): boolean {
  const q = text.trim().toLowerCase();
  return !q || s.name.includes(q) || s.project_root.toLowerCase().includes(q);
}

/** Why a ticked stack's name can't be used, or null. */
export function nameProblem(
  root: string,
  found: DetectedStack[],
  choices: Choices,
  taken: Set<string>,
): string | null {
  const name = choices[root].name.trim();
  if (!name) return "Give it a name.";
  if (taken.has(name)) return "A stack of this space already has this name.";
  const twice = found.some(
    (s) =>
      s.project_root !== root &&
      choices[s.project_root].selected &&
      choices[s.project_root].name.trim() === name,
  );
  return twice ? "Two stacks have this name." : slugError(name);
}

export interface Plan {
  stacks: ImportedStack[];
  environments: number;
  /** Environments of the ticked stacks left out for want of a tier. */
  skipped: number;
}

export function planImport(found: DetectedStack[], choices: Choices, branch: string): Plan {
  let environments = 0;
  let skipped = 0;
  const stacks = found
    .filter((s) => selectable(s) && choices[s.project_root].selected)
    .map((s) => {
      const choice = choices[s.project_root];
      const kept = s.environments.filter((e) => choice.tiers[e.name]);
      environments += kept.length;
      skipped += s.environments.length - kept.length;
      return {
        name: choice.name.trim(),
        project_root: s.project_root,
        tool: s.tool,
        tool_version: s.tool_version,
        trigger_paths: s.trigger_paths,
        module_repos: s.module_repos,
        environments: kept.map((e) => ({
          name: e.name,
          tier: choice.tiers[e.name],
          branch,
          managed_state: false, // the state stays where the repository's own backend keeps it
          backend_config_file: e.backend_config_file,
          var_files: e.var_files,
        })),
      };
    });
  return { stacks, environments, skipped };
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
