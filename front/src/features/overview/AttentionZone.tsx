import { useRef, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { RunStateBadge, ModifierChips } from "@/identity/StateBadge";
import { formatCounts, planCounts } from "@/lib/runOutcome";
import { RelativeTime } from "@/ui/primitives";
import { cn } from "@/ui/cn";
import { shortId } from "@/lib/ids";
import {
  GROUP_LABEL,
  GROUP_LIMIT,
  groupAttention,
  type AttentionGroup,
  type AttentionItem,
} from "./attention";

// The answer to "what is waiting on a decision?" without searching (DESIGN §5.1). A list before the
// matrix in the tab order; j/k move between rows, Enter opens.

export function AttentionZone({
  items,
  total = items.length,
  expanded,
  onToggleGroup,
  spaceName,
  emailOf,
  incomplete = false,
}: {
  /** The rows matching the page's filters. */
  items: AttentionItem[];
  /** How many rows there are without the filters: a filtered zone says what it leaves out. */
  total?: number;
  /** The groups shown in full; the others stop at GROUP_LIMIT rows. */
  expanded: ReadonlySet<AttentionGroup>;
  onToggleGroup: (group: AttentionGroup) => void;
  spaceName: string;
  emailOf: (id: string | null | undefined) => string | null;
  /** Some environments could not be loaded: the list may miss decisions (the page says which). */
  incomplete?: boolean;
}) {
  const list = useRef<HTMLUListElement>(null);
  const move = (e: KeyboardEvent<HTMLUListElement>) => {
    const links = [...(list.current?.querySelectorAll<HTMLAnchorElement>("a[data-row]") ?? [])];
    const i = links.indexOf(document.activeElement as HTMLAnchorElement);
    if (e.key === "j" || e.key === "ArrowDown") {
      e.preventDefault();
      links[Math.min(links.length - 1, i + 1)]?.focus();
    } else if (e.key === "k" || e.key === "ArrowUp") {
      e.preventDefault();
      links[Math.max(0, i - 1)]?.focus();
    }
  };

  return (
    <section aria-labelledby="attention-title" className="rounded-base border border-line bg-surface">
      <h2
        id="attention-title"
        className="flex items-center gap-2 border-b border-line px-4 py-3 text-section font-semibold"
      >
        Attention{" "}
        <span className="text-[13px] font-normal text-muted tabular-nums">
          {items.length < total ? `${items.length} of ${total}` : items.length}
          {incomplete && (
            <>
              <span aria-hidden>+?</span>
              <span className="sr-only"> or more: some environments could not be loaded</span>
            </>
          )}
        </span>
      </h2>
      {items.length === 0 ? (
        <p className="px-3 py-3 text-muted">
          {total > 0
            ? "Nothing that needs attention matches these filters."
            : incomplete
              ? "Nothing needs attention among the environments that loaded — the others are unknown."
              : `Nothing needs attention in ${spaceName}.`}
        </p>
      ) : (
        // j/k are list navigation for keyboard users; arrow keys work too (DESIGN §4.3).
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
        <ul ref={list} onKeyDown={move} className="pb-2">
          {groupAttention(items).map(({ group: g, items: all }) => (
            <li key={g}>
              <div className="eyebrow px-4 pt-3 pb-1">
                {GROUP_LABEL[g]} <span className="font-normal text-muted tabular-nums">{all.length}</span>
              </div>
              <ul id={`attention-${g}`}>
                {(expanded.has(g) ? all : all.slice(0, GROUP_LIMIT)).map((it) => {
                  const run = it.run;
                  const counts = run ? planCounts(run) : null;
                  const who =
                    run?.triggered_by === "manual" ? emailOf(run.trigger_user_id) : run?.triggered_by;
                  return (
                    <li key={it.entry.env.id} className="flex flex-wrap items-stretch">
                      <Link
                        data-row
                        to={it.href}
                        className={cn(
                          "flex min-h-12 min-w-0 flex-1 basis-80 flex-wrap items-center gap-x-3 gap-y-1 border-l-[3px] px-4 py-2 hover:bg-raised",
                          g === "needs_you" ? "border-st-decision" : "border-transparent",
                        )}
                      >
                        {run ? (
                          <RunStateBadge
                            run={run}
                            compact
                            decision={
                              run.state === "unconfirmed"
                                ? g === "needs_you"
                                  ? "needsYou"
                                  : "waiting"
                                : undefined
                            }
                          />
                        ) : (
                          <ModifierChips modifiers={{ drift: it.entry.summary.modifiers.drift }} />
                        )}
                        <span className="text-[14px] font-medium">
                          {it.entry.stack.name} / {it.entry.env.name}
                        </span>
                        {counts && run?.state === "unconfirmed" && (
                          <span className="font-data text-[13px] text-muted">{formatCounts(counts)}</span>
                        )}
                        {run && (
                          <span className="text-[13px] text-muted">
                            {who ? `${who} · ` : ""}
                            <RelativeTime value={run.created_at} />
                          </span>
                        )}
                        {/* Never truncated: who must act is the point of the row. Short of room
                              (a phone), it takes its own line and wraps. */}
                        <span
                          className="min-w-0 flex-1 basis-56 text-[13px] text-muted"
                          title={g === "failed" && run?.error ? run.error : undefined}
                        >
                          {it.reason}
                        </span>
                        {it.stalePlan && <span className="text-[13px] text-muted">↑ Stale plan</span>}
                        {run?.used_mocks && <ModifierChips modifiers={{ mocked: true }} compact />}
                      </Link>
                      {/* A sibling link, not nested: the waiting plan is the one to open next. */}
                      {it.waitingRunId && (
                        <Link
                          to={`/runs/${it.waitingRunId}`}
                          className="link flex min-h-12 items-center px-4 py-2 text-[13px] max-sm:pl-[19px]"
                        >
                          Open the waiting plan{" "}
                          <span className="ml-1 font-data">{shortId(it.waitingRunId)}</span>
                        </Link>
                      )}
                    </li>
                  );
                })}
              </ul>
              {all.length > GROUP_LIMIT && (
                <button
                  type="button"
                  aria-expanded={expanded.has(g)}
                  aria-controls={`attention-${g}`}
                  aria-label={`${expanded.has(g) ? "Show fewer" : `Show all ${all.length}`}: ${GROUP_LABEL[g]}`}
                  onClick={() => onToggleGroup(g)}
                  className="link ml-[19px] flex min-h-9 items-center text-[13px] max-md:min-h-11"
                >
                  {expanded.has(g) ? "Show fewer" : `Show all ${all.length}`}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
