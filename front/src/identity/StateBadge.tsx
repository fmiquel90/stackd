import type { ReactNode } from "react";
import type { Run, RunState } from "@/api/types";
import type { EnvModifiers } from "@/lib/envSummary";
import { formatCounts, outcomeOf, planCounts, type Outcome, type PlanCounts } from "@/lib/runOutcome";
import { failedSegment } from "@/lib/phases";
import { Badge, type Tone } from "@/ui/primitives";
import { cn } from "@/ui/cn";

// The state language of DESIGN §3.2: glyph + label + colour, never colour alone.

export type DecisionForm = "needsYou" | "waiting";

interface Look {
  label: string;
  glyph: string;
  tone: Tone;
  struck?: boolean;
  pulse?: boolean;
}

const RUNNING: Partial<Record<RunState, string>> = {
  preparing: "Preparing",
  planning: "Planning",
  checking: "Checking",
  confirmed: "Applying · starting",
  applying: "Applying",
  running: "Running",
};

const OUTCOME: Record<Outcome, Look> = {
  applied: { label: "Applied", glyph: "✓", tone: "finished" },
  no_changes: { label: "No changes", glyph: "=", tone: "finished" },
  destroyed: { label: "Destroyed", glyph: "✓", tone: "finished" },
  planned: { label: "Planned", glyph: "◇", tone: "finished" },
  executed: { label: "Executed", glyph: "✓", tone: "finished" },
  failed: { label: "Failed", glyph: "✕", tone: "failed" },
  failed_during_apply: { label: "Failed during apply", glyph: "✕", tone: "failed" },
  discarded: { label: "Discarded", glyph: "⊘", tone: "queued", struck: true },
  canceled: { label: "Canceled", glyph: "⊘", tone: "queued", struck: true },
};

export function lookOf(state: RunState, outcome: Outcome | null): Look {
  if (outcome) return OUTCOME[outcome];
  if (state === "queued") return { label: "Queued", glyph: "○", tone: "queued" };
  if (state === "unconfirmed") return { label: "Unconfirmed", glyph: "⏸", tone: "decision" };
  return { label: RUNNING[state] ?? state, glyph: "◐", tone: "running", pulse: true };
}

const SEGMENT_LABEL = {
  prepare: "Prepare",
  plan: "Plan",
  check: "Check",
  decision: "Decision",
  apply: "Apply",
  run: "Run",
};

export interface StateBadgeProps {
  state: RunState;
  outcome?: Outcome | null;
  /** Plan counts shown after APPLIED / PLANNED / DESTROYED. */
  counts?: PlanCounts | null;
  /** FAILED at <segment>. */
  failedAt?: string;
  /** Unconfirmed only: solid "needs you" vs outlined "waiting on someone" (DESIGN §3.2). */
  decision?: DecisionForm;
  /** Short form for dense cells: no counts, no "at …". */
  compact?: boolean;
  className?: string;
}

export function StateBadge({
  state,
  outcome = null,
  counts,
  failedAt,
  decision,
  compact,
  className,
}: StateBadgeProps) {
  const look = lookOf(state, outcome);
  let label = look.label;
  if (!compact && failedAt && outcome === "failed") label = `Failed at ${failedAt.toLowerCase()}`;
  const showCounts =
    !compact && counts && (outcome === "applied" || outcome === "planned" || outcome === "destroyed");
  const needsYou = state === "unconfirmed" && decision === "needsYou";
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <Badge
        tone={look.tone}
        solid={needsYou}
        glyph={<span className={look.pulse ? "rail-pulse" : undefined}>{look.glyph}</span>}
      >
        {/* Compact cells say only "NEEDS YOU": the personal signal is the one that must fit. */}
        {!(needsYou && compact) && <span className={look.struck ? "line-through" : undefined}>{label}</span>}
        {needsYou && <span>{compact ? "Needs you" : "· needs you"}</span>}
      </Badge>
      {showCounts && <span className="font-data text-[13px] text-muted">{formatCounts(counts)}</span>}
    </span>
  );
}

/** StateBadge for a run: derives the outcome, counts and failing segment. */
export function RunStateBadge({
  run,
  decision,
  compact,
  className,
}: {
  run: Run;
  decision?: DecisionForm;
  compact?: boolean;
  className?: string;
}) {
  const outcome = outcomeOf(run);
  const failedAt =
    outcome === "failed"
      ? SEGMENT_LABEL[failedSegment(run, ["prepare", "plan", "check", "decision", "apply", "run"])]
      : undefined;
  return (
    <StateBadge
      state={run.state}
      outcome={outcome}
      counts={planCounts(run)}
      failedAt={failedAt}
      decision={decision}
      compact={compact}
      className={className}
    />
  );
}

/* ---------- Modifiers (DESIGN §3.2 table) ---------- */

export function ModifierChips({
  modifiers,
  compact,
}: {
  modifiers: Partial<EnvModifiers>;
  compact?: boolean;
}) {
  const chips: ReactNode[] = [];
  if (modifiers.mocked)
    chips.push(
      <Badge key="mock" tone="mock" glyph="◆" title="Mocked inputs: this plan is not real">
        {compact ? "Mock" : "Mocked"}
      </Badge>,
    );
  if (modifiers.fallback)
    chips.push(
      <Badge key="fb" tone="decision" glyph="◈" title="A secret came from a fallback, not the real source">
        Fallback
      </Badge>,
    );
  if (modifiers.stale) {
    const n = modifiers.stale.commitsAhead;
    const attenuated = modifiers.stale.affectsProjectRoot === false;
    chips.push(
      <span
        key="stale"
        title={
          attenuated
            ? "The branch moved ahead, but not in this stack's paths"
            : n
              ? `The branch is ${n} commit${n > 1 ? "s" : ""} ahead of the deployed commit`
              : "The branch is ahead of the deployed commit"
        }
        className={cn(
          "text-[13px] text-muted tabular-nums",
          attenuated && "underline decoration-dotted underline-offset-2",
        )}
      >
        ↑{n ?? ""}
        <span className="sr-only"> branch ahead</span>
      </span>,
    );
  }
  if (modifiers.drift)
    chips.push(
      <Badge
        key="drift"
        glyph={modifiers.drift === "error" ? "≈?" : "≈"}
        title={
          modifiers.drift === "error"
            ? "The last drift check could not complete"
            : "Real infrastructure diverged from the last applied state"
        }
      >
        {modifiers.drift === "error" ? "Drift check failed" : "Drift"}
      </Badge>,
    );
  if (modifiers.outOfBand)
    chips.push(
      <Badge key="oob" glyph="⇄" title="The state was changed outside Stackd since its last observation">
        {compact ? "Outside" : "Changed outside"}
      </Badge>,
    );
  if (modifiers.locked)
    chips.push(
      <Badge key="lock" glyph="⚿" title="Environment locked: no run of it starts">
        Locked
      </Badge>,
    );
  if (modifiers.pr)
    chips.push(
      <Badge key="pr" tone="queued" title="A pull-request plan is queued or running on this environment">
        PR
      </Badge>,
    );
  if (!chips.length) return null;
  return <span className="inline-flex flex-wrap items-center gap-1.5">{chips}</span>;
}
