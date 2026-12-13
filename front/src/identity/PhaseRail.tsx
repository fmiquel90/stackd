import type { Segment, SegmentStatus } from "@/lib/phases";
import { cn } from "@/ui/cn";

// The signature element (DESIGN §2.2): the run state machine made visible. Each status has a glyph,
// a colour and a word — the colour is never alone.

const LOOK: Record<SegmentStatus, { glyph: string; text: string; word: string; mini: string }> = {
  pending: { glyph: "○", text: "text-st-queued", word: "pending", mini: "border border-st-queued" },
  active: { glyph: "◐", text: "text-st-running", word: "in progress", mini: "bg-st-running rail-pulse" },
  waiting: { glyph: "⏸", text: "text-st-decision", word: "waiting on a human", mini: "bg-st-decision" },
  done: { glyph: "●", text: "text-st-finished", word: "done", mini: "bg-st-finished" },
  failed: { glyph: "✕", text: "text-st-failed", word: "failed", mini: "bg-st-failed" },
  not_needed: {
    glyph: "–",
    text: "text-muted",
    word: "not needed",
    mini: "border border-dashed border-control",
  },
  not_run: { glyph: "○", text: "text-muted", word: "not run", mini: "border border-control" },
};

export interface PhaseRailProps {
  segments: Segment[];
  variant?: "vertical" | "horizontal" | "mini";
  /** Vertical/horizontal: clicking a segment shows its evidence (plan, checks, logs). */
  onSelect?: (segment: Segment) => void;
  /** v2.1: the segment whose evidence is on screen — the rail is the page's navigation. */
  selected?: Segment["key"] | null;
  /** Mini: accessible summary, e.g. "Unconfirmed, needs your decision, plan +2 ~1 −0". */
  label?: string;
  className?: string;
}

export function PhaseRail({
  segments,
  variant = "vertical",
  onSelect,
  selected,
  label,
  className,
}: PhaseRailProps) {
  if (variant === "mini") {
    return (
      <span
        role="img"
        aria-label={label ?? segments.map((s) => `${s.label} ${LOOK[s.status].word}`).join(", ")}
        className={cn("inline-flex items-center gap-0.5", className)}
      >
        {segments.map((s) => (
          <span key={s.key} className={cn("h-1 w-2.5 rounded-[1px]", LOOK[s.status].mini)} />
        ))}
        {segments.some((s) => s.status === "failed") && (
          <span aria-hidden className="ml-0.5 font-data text-[12px] leading-none text-st-failed">
            ✕
          </span>
        )}
      </span>
    );
  }

  const horizontal = variant === "horizontal";
  return (
    <ol
      aria-label="Run phases"
      className={cn(horizontal ? "flex items-start gap-1 overflow-x-auto" : "flex flex-col gap-1", className)}
    >
      {segments.map((s) => {
        const look = LOOK[s.status];
        const content = (
          <>
            <span
              className={cn(
                "flex items-center gap-1.5 text-ui",
                horizontal && "gap-1 whitespace-nowrap max-sm:text-[13px]",
                look.text,
                s.status === "not_run" && "line-through",
              )}
            >
              {horizontal && (
                <span aria-hidden className={cn("font-data", s.status === "active" && "rail-pulse")}>
                  {look.glyph}
                </span>
              )}
              <span
                className={
                  s.status === "pending" || s.status.startsWith("not") ? "text-muted" : "text-primary"
                }
              >
                {s.label}
              </span>
            </span>
            <span className="sr-only">: {look.word}</span>
            {s.meta && horizontal && (
              // Narrow cells: one part per line, each cut with an ellipsis rather than running into
              // the next segment ("<1s", "+1 ~0 −0", "alice@dev.local").
              <span
                className="flex w-full min-w-0 flex-col text-[12px] text-muted tabular-nums"
                title={s.meta}
              >
                {s.meta.split(" · ").map((part, j) => (
                  <span key={j} className={cn("truncate", /^[+~−-]\d/.test(part) && "font-data")}>
                    {part}
                  </span>
                ))}
              </span>
            )}
            {s.meta && !horizontal && (
              // Breaks only between the parts ("<1s · +1 ~0 −0"), never inside the counts.
              <span className="block text-[13px] text-muted tabular-nums">
                {s.meta.split(" · ").map((part, j) => (
                  // Diff counts are data (mono); durations and "1 fail" read as prose.
                  <span key={j} className={cn("whitespace-nowrap", /^[+~−-]\d/.test(part) && "font-data")}>
                    {j > 0 && " · "}
                    {part}
                  </span>
                ))}
              </span>
            )}
          </>
        );
        return (
          <li
            key={s.key}
            className={cn(
              "relative",
              horizontal ? "min-w-0 flex-1 border-t-2 pt-1.5" : "",
              horizontal && segmentBorder(s.status),
            )}
          >
            {(() => {
              const isSel = selected === s.key;
              const body = horizontal ? (
                content
              ) : (
                <span className="flex w-full items-start gap-3">
                  <span
                    aria-hidden
                    className={cn(
                      "font-data text-ui leading-[22px]",
                      look.text,
                      s.status === "active" && "rail-pulse",
                    )}
                  >
                    {look.glyph}
                  </span>
                  <span className="flex min-w-0 flex-col">{content}</span>
                </span>
              );
              const box = horizontal
                ? // ≥ 44 px tall on phones (DESIGN §7): the rail is the on-call path to the logs.
                  "-mx-1 flex w-[calc(100%+0.5rem)] min-w-0 flex-col items-start rounded-base px-1 text-left hover:bg-raised max-md:min-h-11"
                : cn(
                    "flex w-full rounded-base px-3 py-2.5 text-left",
                    isSel ? "bg-raised" : "hover:bg-raised/60",
                  );
              return onSelect ? (
                <button
                  type="button"
                  onClick={() => onSelect(s)}
                  aria-current={isSel ? "true" : undefined}
                  className={box}
                  aria-label={`${s.label}: ${look.word}${s.meta ? `, ${s.meta}` : ""}`}
                >
                  {body}
                </button>
              ) : (
                <div className={box}>{body}</div>
              );
            })()}
          </li>
        );
      })}
    </ol>
  );
}

function segmentBorder(status: SegmentStatus): string {
  return {
    pending: "border-st-queued border-dashed",
    active: "border-st-running",
    waiting: "border-st-decision",
    done: "border-st-finished",
    failed: "border-st-failed",
    not_needed: "border-control border-dashed",
    not_run: "border-control",
  }[status];
}
