import type { BulkOutcome, BulkPlanRun, BulkPlanSummary } from "@/api/resources";
import type { EnvEntry } from "@/features/data/spaceEnvs";
import { describeRunError } from "@/lib/runErrors";

// Pure logic of a bulk plan (SPECS §24, DESIGN §5.13).

/** The API refuses more at once. */
export const MAX_ENVIRONMENTS = 500;

type Counts = Record<BulkOutcome, number>;

export const total = (c: Counts) => Object.values(c).reduce((a, b) => a + b, 0);
/** Runs still to come: the page is not final while there is one. */
export const pending = (c: Counts) => c.waiting + c.running;
export const isUnderWay = (b: Pick<BulkPlanSummary, "counts">) => pending(b.counts) > 0;

const s = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const environmentsText = (n: number) => s(n, "environment");

/** "12 to review · 1 failed · 170 unchanged": what came out so far, nothing at zero. */
export function outcomeText(c: Counts): string {
  return [
    c.review && `${c.review} to review`,
    c.failed && `${c.failed} failed`,
    c.unchanged && `${c.unchanged} unchanged`,
    c.canceled && `${c.canceled} canceled`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Why a plan is worth a look, besides its counters. */
export function reviewReasons(r: BulkPlanRun): string[] {
  const counted = Object.values(r.plan_summary ?? {}).some((n) => !!n);
  const warned = r.warned_checks.filter(Boolean);
  return [
    r.has_changes && !counted && "only outputs change",
    r.used_mocks && "planned with a mock: the result may differ with the real value",
    r.used_secret_fallback && "a secret came from its fallback: the result may differ",
    r.warned_checks.length > 0 &&
      (warned.length ? `warning from ${warned.join(", ")}` : "a check raised a warning"),
  ].filter((x) => typeof x === "string");
}

export const failureText = (r: BulkPlanRun) => describeRunError(r.error)?.title ?? "failed";

const weight = (r: BulkPlanRun) => ((r.plan_summary?.destroy ?? 0) > 0 ? 0 : r.has_changes ? 1 : 2);

/** One outcome's runs. To review: what destroys first, then what changes, then what is only unsure. */
export function runsOf(runs: BulkPlanRun[], ...outcomes: BulkOutcome[]): BulkPlanRun[] {
  return runs
    .filter((r) => outcomes.includes(r.outcome))
    .map((r, i) => ({ r, i }))
    .sort((a, b) => weight(a.r) - weight(b.r) || a.i - b.i)
    .map(({ r }) => r);
}

/** What will hold an environment's plan back, said before asking for it. */
export function holdNote(e: EnvEntry): string | null {
  if (e.env.locked) return "locked: planned once unlocked";
  if (e.summary.primary?.state === "unconfirmed") return "planned once its pending plan is decided";
  return null;
}
