import type { Environment, Run, TierDef } from "@/api/types";
import type { EnvEntry } from "@/features/data/spaceEnvs";
import { checkEntries } from "@/lib/phases";
import { describeRunError } from "@/lib/runErrors";
import { canApply } from "@/lib/envSummary";

// The attention zone (DESIGN §5.1): what needs a human, grouped, each env in its first matching group.

export type AttentionGroup = "needs_you" | "waiting" | "blocked" | "failed" | "drift";

export const GROUP_LABEL: Record<AttentionGroup, string> = {
  needs_you: "Needs you",
  waiting: "Waiting on someone",
  blocked: "Blocked",
  failed: "Failed",
  drift: "Drift",
};

export const GROUP_ORDER: AttentionGroup[] = ["needs_you", "waiting", "blocked", "failed", "drift"];

export interface AttentionItem {
  group: AttentionGroup;
  entry: EnvEntry;
  run: Run | null;
  /** Why it is here / what is missing, in words. */
  reason: string;
  /** The plan was computed on a commit the branch has since moved past. */
  stalePlan: boolean;
  /** Where Enter goes. */
  href: string;
  /** A newer plan queued behind this blocked (mocked) run: it runs once this one is discarded. */
  waitingRunId?: string | null;
}

/** Rows shown per group before "Show all": a long zone must not push the matrix out of reach. */
export const GROUP_LIMIT = 5;

/**
 * The zone's groups, in order. Only the first rows of a long group show, so their order matters:
 * the decision waiting longest first (as the run page's "next decision"), the latest failure first.
 */
export function groupAttention(items: AttentionItem[]): { group: AttentionGroup; items: AttentionItem[] }[] {
  const at = (it: AttentionItem) => it.run?.created_at ?? "";
  return GROUP_ORDER.map((group) => ({
    group,
    items: items
      .filter((it) => it.group === group)
      .sort((a, b) => (group === "failed" ? at(b).localeCompare(at(a)) : at(a).localeCompare(at(b)))),
  })).filter((g) => g.items.length > 0);
}

export function isStalePlan(run: Run, env: Environment): boolean {
  return (
    run.state === "unconfirmed" &&
    !!env.head_sha &&
    !!run.commit_sha &&
    !env.head_sha.startsWith(run.commit_sha) &&
    !run.commit_sha.startsWith(env.head_sha)
  );
}

export function attentionOf(entry: EnvEntry, envHref: string): AttentionItem | null {
  const { summary, env, rights } = entry;
  const run = summary.primary;
  if (run?.state === "unconfirmed" && rights) {
    const stalePlan = isStalePlan(run, env);
    const base = { entry, run, stalePlan, href: `/runs/${run.id}?tab=plan` };
    if (rights.blockedForAll.length) {
      // A mocked plan that can never be applied holds the env: a real-input plan (e.g. the cascade
      // from the upstream's first apply) waits behind it until someone discards it (UX review #2).
      const waiting = run.used_mocks ? waitingBehind(run, entry.runs) : null;
      return waiting
        ? {
            ...base,
            group: "blocked",
            reason: "A plan with real inputs is waiting behind it — discard this one",
            waitingRunId: waiting,
          }
        : { ...base, group: "blocked", reason: rights.blockedForAll[0] };
    }
    if (rights.needsYou) return { ...base, group: "needs_you", reason: "you can confirm" };
    return {
      ...base,
      group: "waiting",
      reason: entry.whoMayConfirm ? `needs ${entry.whoMayConfirm}` : rights.confirm.reasons[0],
    };
  }
  if (run && (summary.outcome === "failed" || summary.outcome === "failed_during_apply")) {
    return {
      group: "failed",
      entry,
      run,
      stalePlan: false,
      reason:
        summary.outcome === "failed_during_apply"
          ? "failed during apply — infrastructure may be partially changed"
          : failureReason(run),
      href: `/runs/${run.id}?tab=logs`,
    };
  }
  if (summary.modifiers.drift) {
    return {
      group: "drift",
      entry,
      run: null,
      stalePlan: false,
      reason:
        summary.modifiers.drift === "error"
          ? "the last drift check could not complete"
          : "real infrastructure diverged from the applied state",
      href: env.drift_run_id ? `/runs/${env.drift_run_id}?tab=plan` : envHref,
    };
  }
  if (summary.modifiers.outOfBand) {
    return {
      group: "drift",
      entry,
      run: null,
      stalePlan: false,
      reason: "the state was changed outside Stackd",
      href: envHref,
    };
  }
  return null;
}

/** The matrix's columns: the tiers present, in the catalog's order (DESIGN §5.1). */
export function tierColumns(entries: EnvEntry[], catalog: TierDef[] | undefined): string[] {
  const position = (t: string) => catalog?.find((d) => d.name === t)?.position ?? 999;
  return [...new Set(entries.map((e) => e.env.tier))].sort(
    (a, b) => position(a) - position(b) || a.localeCompare(b),
  );
}

/** One line of the matrix. A stack takes as many as it has environments in its fullest tier. */
export interface MatrixLine<S> {
  stack: S;
  /** The line's index within its stack, and how many the stack takes. */
  index: number;
  of: number;
  /** One per column: the tier's index-th environment, by position then name. */
  cells: (EnvEntry | undefined)[];
}

export function matrixLines<S extends { id: string }>(
  stacks: S[],
  entries: EnvEntry[],
  columns: string[],
): MatrixLine<S>[] {
  const cellsOf = new Map<string, EnvEntry[]>();
  for (const e of entries) {
    const key = `${e.stack.id}/${e.env.tier}`;
    cellsOf.set(key, [...(cellsOf.get(key) ?? []), e]);
  }
  for (const list of cellsOf.values())
    list.sort((a, b) => a.env.position - b.env.position || a.env.name.localeCompare(b.env.name));
  return stacks.flatMap((stack) => {
    const byTier = columns.map((t) => cellsOf.get(`${stack.id}/${t}`) ?? []);
    const of = Math.max(1, ...byTier.map((l) => l.length));
    return Array.from({ length: of }, (_, index) => ({
      stack,
      index,
      of,
      cells: byTier.map((l) => l[index]),
    }));
  });
}

export type StateFilter = "all" | "attention" | "needs_you" | "running" | "failed" | "drift" | "stale";

export const STATE_FILTERS: { value: StateFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "attention", label: "Needs attention" },
  { value: "needs_you", label: "Needs you" },
  { value: "running", label: "Running" },
  { value: "failed", label: "Failed" },
  { value: "drift", label: "Drift" },
  { value: "stale", label: "Branch ahead" },
];

export function matchesState(entry: EnvEntry, f: StateFilter, envHref: string): boolean {
  const { summary } = entry;
  switch (f) {
    case "all":
      return true;
    case "attention":
      return attentionOf(entry, envHref) !== null;
    case "needs_you":
      return !!entry.rights?.needsYou;
    case "running":
      return (summary.active || summary.modifiers.pr) && summary.primary?.state !== "unconfirmed";
    case "failed":
      return summary.outcome === "failed" || summary.outcome === "failed_during_apply";
    case "drift":
      return !!summary.modifiers.drift || summary.modifiers.outOfBand;
    case "stale":
      return !!summary.modifiers.stale;
  }
}

/** A failure in words: the failing check when there is one, else the error as a sentence (never
 *  the raw machine code — `missing_upstream_output:demo-network/dev:network_name`). */
export function failureReason(run: Run): string {
  const failing = checkEntries(run.check_results).find((c) => c.status === "fail");
  if (failing) return `check ${failing.name} failed${failing.stage ? ` at ${failing.stage}` : ""}`;
  return describeRunError(run.error)?.title ?? "failed";
}

/**
 * The plan to apply queued behind `run` on its env, if any: the API's `waiting_run_ids` when it sends
 * them, else the oldest queued run created after it among the env's runs we already hold. A
 * plan-only run (a pull request's, a drift check) is no reason to discard the one in front.
 */
export function waitingBehind(run: Run, runs: Run[]): string | null {
  const planOnly = new Set(runs.filter((r) => !canApply(r)).map((r) => r.id));
  const waiting = run.waiting_run_ids?.find((id) => !planOnly.has(id));
  if (waiting || run.waiting_run_ids?.length) return waiting ?? null;
  const queued = runs
    .filter((r) => r.id !== run.id && r.state === "queued" && canApply(r) && r.created_at > run.created_at)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  return queued[0]?.id ?? null;
}
