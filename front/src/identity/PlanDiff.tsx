import { Fragment, useMemo, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import {
  groupByAction,
  outputMatches,
  parsePlan,
  resourceMatches,
  type PlanAction,
  type PlanResource,
} from "@/lib/planParse";
import type { PlanCounts } from "@/lib/runOutcome";
import { Banner, EmptyState, Input } from "@/ui/primitives";
import { cn } from "@/ui/cn";

// The Plan tab (DESIGN §5.2). Destroys and replaces come first and can never be collapsed, filtered
// out or hidden by search — search only highlights in them. Anything the parser did not recognise is
// shown verbatim above the groups (planParse never drops a line).

const ACTION: Record<PlanAction, { label: string; glyph: string; text: string }> = {
  destroy: { label: "Destroy", glyph: "−", text: "text-df-destroy" },
  replace: { label: "Replace", glyph: "±", text: "text-df-replace" },
  create: { label: "Create", glyph: "+", text: "text-df-create" },
  update: { label: "Update", glyph: "~", text: "text-df-update" },
  read: { label: "Read", glyph: "<=", text: "text-df-read" },
  move: { label: "Move", glyph: "→", text: "text-df-read" },
  other: { label: "Other", glyph: "·", text: "text-df-read" },
};

const ALWAYS_OPEN: PlanAction[] = ["destroy", "replace"];

/** Big mono summary; zeros are neutral so the eye lands on what changes (DESIGN §3.5). */
export function PlanCountsBig({ counts, className }: { counts: PlanCounts; className?: string }) {
  const part = (n: number, glyph: string, cls: string, word: string) => (
    <span className={n ? cls : "text-muted"} aria-label={`${n} to ${word}`}>
      {glyph}
      {n}
    </span>
  );
  return (
    <span className={cn("inline-flex gap-3 font-data text-[20px] leading-7 font-medium", className)}>
      {part(counts.add, "+", "text-df-create", "add")}
      {part(counts.change, "~", "text-df-update", "change")}
      {part(counts.destroy, "−", "text-df-destroy", "destroy")}
    </span>
  );
}

function lineClass(line: string): string {
  const t = line.trimStart();
  if (t.startsWith("-/+") || t.startsWith("+/-")) return "text-df-replace";
  if (t.startsWith("+")) return "text-df-create";
  if (t.startsWith("-")) return "text-df-destroy";
  if (t.startsWith("~")) return "text-df-update";
  if (t.startsWith("#")) return "text-muted";
  return "text-primary";
}

/**
 * A resource address with line-break opportunities only at its structure (after `.` and `/`, before
 * `[`), so `module.vpc.aws_subnet.private["a"]` wraps between segments, never inside a name.
 */
export function addressBreaks(text: string): ReactNode {
  const parts = text.split(/(?<=[./])|(?=\[)/);
  if (parts.length < 2) return text;
  return parts.map((p, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {p}
    </Fragment>
  ));
}

function Highlight({ text, query, address }: { text: string; query: string; address?: boolean }) {
  const show = address ? addressBreaks : (t: string) => t;
  if (!query) return <>{show(text)}</>;
  const i = text.toLowerCase().indexOf(query.toLowerCase());
  if (i < 0) return <>{show(text)}</>;
  return (
    <>
      {show(text.slice(0, i))}
      <mark className="rounded-[1px] bg-raised text-primary outline outline-1 outline-ring">
        {show(text.slice(i, i + query.length))}
      </mark>
      {show(text.slice(i + query.length))}
    </>
  );
}

function Body({ lines, query }: { lines: string[]; query: string }) {
  return (
    <pre className="overflow-x-auto rounded-base bg-sunken px-3 py-2 font-data text-[13px] leading-[18px]">
      {lines.map((l, i) => (
        <div key={i} className={lineClass(l)}>
          <Highlight text={l || " "} query={query} />
        </div>
      ))}
    </pre>
  );
}

const matches = resourceMatches;

function hint(r: PlanResource): string {
  if (r.forcesReplacement.length) return `forces replacement: ${r.forcesReplacement.join(", ")}`;
  if (r.notes.length) return r.notes[0].replace(/^# \(|\)$/g, "");
  if (r.changedAttributes.length)
    return `${r.changedAttributes.length} attribute${r.changedAttributes.length > 1 ? "s" : ""}`;
  return r.phrase;
}

function ResourceRow({
  r,
  query,
  open,
  action,
  after,
}: {
  r: PlanResource;
  query: string;
  open: boolean;
  action?: ReactNode;
  /** Rendered under the row (its review threads, the comment composer). */
  after?: ReactNode;
}) {
  const a = ACTION[r.action];
  const header = (
    <span className="flex min-w-0 flex-col">
      <span className="flex min-w-0 items-baseline gap-2">
        <span aria-hidden className={cn("w-4 shrink-0 font-data", a.text)}>
          {a.glyph}
        </span>
        {/* Breaks at the address structure; overflow-wrap only for a single segment wider than the row. */}
        <span className="min-w-0 font-data [overflow-wrap:anywhere]">
          <Highlight text={r.address} query={query} address />
        </span>
        <span className="min-w-0 truncate text-[13px] text-muted max-sm:hidden">{hint(r)}</span>
        <span className="sr-only">{a.label.toLowerCase()}</span>
      </span>
      {/* < 640 px the hint takes its own line under the address instead of squeezing it. */}
      <span className="truncate pl-6 text-[13px] text-muted sm:hidden">{hint(r)}</span>
    </span>
  );
  if (open) {
    return (
      <li className="flex flex-col gap-1.5 py-1.5">
        <div className="flex items-start justify-between gap-2">
          {header}
          {action}
        </div>
        {r.notes.length > 0 && (
          <div className="pl-6 font-data text-[13px] text-muted">{r.notes.join(" ")}</div>
        )}
        {r.body.length > 0 && <Body lines={r.body} query={query} />}
        {after}
      </li>
    );
  }
  // A search that matches the resource (address, attribute or a value in its body) opens it.
  const expand = !!query && matches(r, query);
  // The action sits beside the <summary>, not inside it: a control nested in a disclosure toggle is
  // unreachable as itself for assistive technology (WCAG 4.1.2).
  return (
    <li className="relative py-0.5">
      <details className="group" open={expand || undefined}>
        <summary
          className={cn(
            "flex min-h-8 cursor-pointer list-none items-start gap-2 rounded-base px-1.5 py-1.5 hover:bg-raised",
            !!action && "pr-10",
          )}
        >
          <span className="flex min-w-0 items-baseline gap-1">
            <ChevronRight
              size={14}
              strokeWidth={1.5}
              aria-hidden
              className="shrink-0 self-center text-muted group-open:rotate-90"
            />
            {header}
          </span>
        </summary>
        <div className="mt-1 flex flex-col gap-1.5 pl-6">
          {r.notes.length > 0 && <div className="font-data text-[13px] text-muted">{r.notes.join(" ")}</div>}
          <Body lines={r.body} query={query} />
        </div>
      </details>
      {action && <span className="absolute top-1 right-1">{action}</span>}
      {after && <div className="mt-1 pl-6">{after}</div>}
    </li>
  );
}

export interface PlanDiffProps {
  /** Plan text lines (the `plan` log section) — null when the run has none. */
  lines: string[] | null;
  counts: PlanCounts | null;
  query: string;
  onQueryChange: (q: string) => void;
  /** Per-resource action slot (e.g. "comment on this resource"). */
  resourceAction?: (r: PlanResource) => ReactNode;
  /** Rendered under a resource row (inline review threads, the comment composer at the row). */
  renderAfterResource?: (r: PlanResource) => ReactNode;
  /** Marks the search field so a page shortcut (`/`) can focus it. */
  searchId?: string;
  /** Shown when there is no plan text (link to the logs). */
  emptyHint?: ReactNode;
}

export function PlanDiff({
  lines,
  counts,
  query,
  onQueryChange,
  resourceAction,
  renderAfterResource,
  searchId,
  emptyHint,
}: PlanDiffProps) {
  const plan = useMemo(() => (lines && lines.length ? parsePlan(lines) : null), [lines]);
  const groups = useMemo(() => (plan ? groupByAction(plan) : []), [plan]);
  const tagOnly = plan?.resources.filter((r) => r.tagOnly) ?? [];
  const q = query.trim();

  if (!plan) {
    return (
      <div className="flex flex-col gap-3">
        {counts && <PlanCountsBig counts={counts} />}
        <EmptyState title="No plan output for this run">{emptyHint}</EmptyState>
      </div>
    );
  }

  const visible = (action: PlanAction, rs: PlanResource[]) =>
    ALWAYS_OPEN.includes(action) ? rs : rs.filter((r) => matches(r, q));
  // One counter: matching resources (destroys and replaces included) plus matching output lines.
  const outputHits = outputMatches(plan, q);
  const matchCount = plan.resources.filter((r) => matches(r, q)).length + outputHits;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {counts ? <PlanCountsBig counts={counts} /> : <span className="text-muted">{plan.summary}</span>}
        <label className="flex items-center gap-2 max-sm:w-full">
          <span className="sr-only">Search the plan</span>
          <Input
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            data-search={searchId}
            placeholder="Search addresses, values, outputs ( / )"
            className="w-72 max-sm:min-w-0 max-sm:flex-1"
          />
          {q && (
            <span className="text-[13px] whitespace-nowrap text-muted tabular-nums" aria-live="polite">
              {matchCount} match{matchCount === 1 ? "" : "es"}
            </span>
          )}
        </label>
      </div>

      {plan.unparsed.length > 0 && (
        <Banner tone="info" title="Plan output the parser did not recognise — shown as printed">
          <Body lines={plan.unparsed} query={q} />
        </Banner>
      )}

      {groups.map(({ action, resources }) => {
        const a = ACTION[action];
        const shown = visible(action, resources);
        const open = ALWAYS_OPEN.includes(action);
        return (
          <section key={action} aria-label={`${a.label.toLowerCase()} ${resources.length}`}>
            <h3 className="mb-1.5 flex items-center gap-2 border-b border-line pb-1.5 text-[14px] font-semibold">
              <span aria-hidden className={cn("font-data text-[14px]", a.text)}>
                {a.glyph}
              </span>
              <span className={a.text}>{a.label}</span>
              <span className="font-normal text-muted tabular-nums">{resources.length}</span>
              {open && <span className="ml-auto text-[13px] font-normal text-muted">Always expanded</span>}
            </h3>
            <ul>
              {shown.map((r) => (
                <ResourceRow
                  key={`${r.address}:${r.line}`}
                  r={r}
                  query={q}
                  open={open}
                  action={resourceAction?.(r)}
                  after={renderAfterResource?.(r)}
                />
              ))}
            </ul>
          </section>
        );
      })}

      {tagOnly.length > 0 && (
        <details
          className="rounded-base border border-line px-4 py-2.5"
          open={(!!q && tagOnly.some((r) => matches(r, q))) || undefined}
        >
          <summary className="min-h-6 cursor-pointer py-1 max-md:py-3 text-[14px] text-muted">
            ~ Tag-only updates · {tagOnly.length} (collapsed, counted)
          </summary>
          <ul className="mt-2">
            {tagOnly
              .filter((r) => matches(r, q))
              .map((r) => (
                <ResourceRow
                  key={`${r.address}:${r.line}`}
                  r={r}
                  query={q}
                  open={false}
                  action={resourceAction?.(r)}
                  after={renderAfterResource?.(r)}
                />
              ))}
          </ul>
        </details>
      )}

      {plan.outputs.length > 0 && (
        <details className="rounded-base border border-line px-4 py-2.5" open={outputHits > 0 || undefined}>
          <summary className="min-h-6 cursor-pointer py-1 max-md:py-3 text-[14px] text-muted">
            Changes to outputs
          </summary>
          <div className="mt-2">
            <Body lines={plan.outputs.slice(1)} query={q} />
          </div>
        </details>
      )}

      {plan.summary && <div className="text-[13px] text-muted">{plan.summary}</div>}

      {plan.preamble.some((l) => l.trim()) && (
        <details>
          <summary className="min-h-6 cursor-pointer py-1 max-md:py-3 text-[13px] text-muted">
            Plan legend (as printed by the tool)
          </summary>
          <Body lines={plan.preamble.filter((l) => l.trim())} query="" />
        </details>
      )}
    </div>
  );
}
