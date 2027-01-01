import type { Environment, Run } from "@/api/types";
import { isActive, outcomeOf, type Outcome } from "./runOutcome";

// The truth of an environment (DESIGN §2.3). Every place that summarises an env — the overview cell,
// the stack page, the graph node, ⌘K — goes through this one function.

export interface EnvModifiers {
  drift: "drifted" | "error" | null;
  /** The state was written outside Stackd (SPECS §19.7, unmanaged state). */
  outOfBand: boolean;
  /** Branch head ahead of the deployed commit; `commitsAhead` is null until the API computes it. */
  stale: { commitsAhead: number | null; affectsProjectRoot: boolean | null } | null;
  locked: boolean;
  mocked: boolean;
  fallback: boolean;
  /** A pull-request plan is queued or running on the env; it never stands for it. */
  pr: boolean;
}

export interface EnvSummary {
  /** Active run that can change the env, else the last real tracked/destroy outcome. Null: none. */
  primary: Run | null;
  active: boolean;
  outcome: Outcome | null;
  /** Commit of the last finished tracked run (applied or no changes). */
  deployedSha: string | null;
  modifiers: EnvModifiers;
}

/** Runs that may stand for the env when it is idle (DESIGN §2.3 rule 2). */
function isRealOutcome(run: Run): boolean {
  if (run.type !== "tracked" && run.type !== "destroy") return false;
  if (run.triggered_by === "schedule") return false; // drift checks are proposed, but be explicit
  const o = outcomeOf(run);
  return o !== null && o !== "discarded" && o !== "canceled";
}

/** What a plan-only run is for: a pull request, a drift check or a bulk plan. */
export function planOnlyKind(run: Pick<Run, "triggered_by" | "bulk_plan_id">): "pr" | "drift" | "bulk" {
  if (run.triggered_by === "schedule") return "drift";
  return run.bulk_plan_id ? "bulk" : "pr";
}

/** Plan-only: a PR plan, a drift check or a bulk plan. It occupies the env for a while but says nothing of it. */
const isPlanOnly = (run: Run) => run.type === "proposed";

/** Whether the run's plan may end in an apply: not a pull request's plan, a drift check, a bulk plan or a command. */
export const canApply = (run: Run) => run.type === "tracked" || run.type === "destroy";

const byNewest = (a: Run, b: Run) => b.created_at.localeCompare(a.created_at);

export function summarizeEnv(env: Environment, runs: Run[]): EnvSummary {
  const sorted = [...runs].sort(byNewest);
  // The run that holds the env (unique per env, SPECS §3.5 — the index excludes `queued`) wins over a
  // queued one: a queued run behind an unconfirmed plan must not hide the pending decision.
  // Plan-only runs are left out: a drift check queued on a failed env must not hide the failure.
  const live = sorted.filter((r) => isActive(r.state) && !isPlanOnly(r));
  const activeRun = live.find((r) => r.state !== "queued") ?? live[0] ?? null;
  const primary = activeRun ?? sorted.find(isRealOutcome) ?? null;
  const deployed = sorted.find((r) => r.type === "tracked" && r.state === "finished");

  return {
    primary,
    active: activeRun !== null,
    outcome: primary ? outcomeOf(primary) : null,
    deployedSha: deployed?.commit_sha ?? null,
    modifiers: {
      drift: env.drift_status === "drifted" || env.drift_status === "error" ? env.drift_status : null,
      outOfBand: env.out_of_band_change !== null,
      stale: env.stale
        ? { commitsAhead: env.commits_ahead, affectsProjectRoot: env.affects_project_root }
        : null,
      locked: env.locked,
      mocked: Boolean(primary?.used_mocks),
      fallback: Boolean(primary?.used_secret_fallback),
      pr: sorted.some((r) => isActive(r.state) && isPlanOnly(r) && planOnlyKind(r) === "pr"),
    },
  };
}

/** Sort key for "worst first": needs a decision < failed < drift < running < fine < never ran. */
export function severity(s: EnvSummary): number {
  if (s.primary?.state === "unconfirmed") return 0;
  if (s.outcome === "failed" || s.outcome === "failed_during_apply") return 1;
  if (s.modifiers.drift || s.modifiers.outOfBand) return 2;
  if (s.active) return 3;
  if (s.primary) return 4;
  return 5;
}

/** The env page's drift line when no drift is flagged (DESIGN §5.8). `unknown` is not `in_sync`:
 *  the scheduler stamps `last_drift_checked_at` even when it had nothing to compare against (no
 *  applied run yet), so the check time is shown only next to a real "in sync" result. */
export function driftCheckText(env: Environment): { text: string; checkedAt: string | null } {
  const inSync = env.drift_status === "in_sync";
  const text = !env.drift_check_enabled
    ? "Drift detection off"
    : inSync
      ? "No drift detected"
      : "Drift not checked yet";
  return { text, checkedAt: inSync ? env.last_drift_checked_at : null };
}
