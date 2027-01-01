import { forwardRef, type ReactNode } from "react";
import type { EnvSummary } from "@/lib/envSummary";
import { formatCounts, planCounts } from "@/lib/runOutcome";
import { age } from "@/lib/time";
import { cn } from "@/ui/cn";
import { ModifierChips, RunStateBadge } from "./StateBadge";

// One environment in the overview matrix, the stack page and the graph node (DESIGN §5.1). It renders
// `summarizeEnv` — the active run, else the last real outcome — never "the latest run" (§2.3).

export interface EnvCellProps {
  summary: EnvSummary;
  /** The viewer can confirm the env's pending run: solid amber + decision tint. */
  needsYou?: boolean;
  /** Selection mark (matrix cursor, selected graph node). */
  selected?: boolean;
  /** Highlighted as a downstream of the selected cell (cascade preview). */
  downstream?: "will_plan" | "plans_if_outputs_change";
  /** Extra line (graph node: stack/env title). */
  title?: ReactNode;
  /** The environment's name, before its age: for a matrix column that holds several names. */
  name?: string;
  now?: Date;
  /** The env's runs could not be loaded: its state is unknown — never shown as "Never run". */
  unknown?: boolean;
  className?: string;
}

export const EnvCell = forwardRef<HTMLDivElement, EnvCellProps>(function EnvCell(
  { summary, needsYou, selected, downstream, title, name, now, unknown, className },
  ref,
) {
  const run = unknown ? null : summary.primary;
  const counts = run ? planCounts(run) : null;
  const pending = run?.state === "unconfirmed";
  const label = run
    ? [
        run.state === "unconfirmed"
          ? needsYou
            ? "Unconfirmed, needs your decision"
            : "Unconfirmed, waiting on someone"
          : null,
        counts && pending ? `plan ${formatCounts(counts)}` : null,
      ]
        .filter(Boolean)
        .join(", ") || undefined
    : undefined;

  // Only the matrix and the graph select cells: elsewhere (env header, stack table) the cell sits
  // flush with its column, without the selection gutter.
  const nameTag = name && <span className="mr-0.5 text-[13px] font-medium">{name}</span>;
  const framed = selected !== undefined || downstream !== undefined;
  return (
    <div
      ref={ref}
      data-selected={selected || undefined}
      className={cn(
        "flex min-w-[180px] flex-col gap-1",
        framed && "rounded-base border-l-2 px-2 py-1.5",
        framed &&
          (selected ? "border-ring" : downstream ? "border-dashed border-ring" : "border-transparent"),
        className,
      )}
    >
      {title}
      {run ? (
        <>
          {/* v2.1: one encoding per state — the badge. The mini rail stays on run lists. */}
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1" aria-label={label}>
            <RunStateBadge
              run={run}
              compact
              decision={pending ? (needsYou ? "needsYou" : "waiting") : undefined}
            />
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            {nameTag}
            <time
              dateTime={run.finished_at ?? run.created_at}
              className="text-[13px] text-muted tabular-nums"
            >
              {age(run.finished_at ?? run.created_at, now)}
            </time>
            {pending && counts && (
              <span className="font-data text-[13px] text-muted">{formatCounts(counts)}</span>
            )}
            <ModifierChips modifiers={summary.modifiers} compact />
          </span>
        </>
      ) : unknown ? (
        // An error is not an absence: "unknown", with a glyph and words (never colour alone).
        <span className="flex flex-wrap items-center gap-1.5" title="Its runs could not be loaded">
          <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-st-failed">
            <span aria-hidden className="font-data text-[14px] leading-none">
              ?
            </span>
            Couldn't load
          </span>
          {nameTag}
          {/* Env-level modifiers (drift, branch ahead, lock) come from the env itself: still true. */}
          <ModifierChips modifiers={summary.modifiers} compact />
        </span>
      ) : (
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="text-[13px] text-muted">Never run</span>
          {nameTag}
          <ModifierChips modifiers={summary.modifiers} compact />
        </span>
      )}
      {downstream && (
        <span className="text-[13px] text-muted">
          {downstream === "will_plan" ? "↳ will plan" : "↳ plans if outputs change"}
        </span>
      )}
    </div>
  );
});
