import { useEffect, useRef, type KeyboardEvent } from "react";
import { useNavigate } from "react-router-dom";
import type { Stack } from "@/api/types";
import type { EnvEntry } from "@/features/data/spaceEnvs";
import { EnvCell } from "@/identity/EnvCell";
import type { CascadeStep } from "@/lib/cascade";
import { cn } from "@/ui/cn";
import { formatCounts, planCounts } from "@/lib/runOutcome";
import { lookOf } from "@/identity/StateBadge";
import { age } from "@/lib/time";
import { matrixLines } from "./attention";

// The stack × tier matrix (DESIGN §5.1): an ARIA grid with one roving tab stop. Rows are stacks,
// columns are tiers; a stack with several environments in a tier (one per region) takes as many lines,
// so every environment stays one cell. h/j/k/l and arrows go to the next environment in that
// direction, Enter opens it, r opens its run, s toggles the downstream preview.

export interface Selection {
  stack: string;
  env: string;
}

export function Matrix({
  stacks,
  entries,
  columns,
  selected,
  onSelect,
  downstream,
  envHref,
  onToggleCascade,
  fourEyesTiers,
  cascadeOn = false,
  restoreFocus = false,
}: {
  stacks: Stack[];
  entries: EnvEntry[];
  /** Tier names, in order. */
  columns: string[];
  selected: Selection | null;
  onSelect: (s: Selection) => void;
  downstream: Map<string, CascadeStep>;
  envHref: (stack: string, env: string) => string;
  onToggleCascade: () => void;
  fourEyesTiers: Set<string>;
  cascadeOn?: boolean;
  /** Focus the selected cell once it renders (coming back to the overview with ?sel=). */
  restoreFocus?: boolean;
}) {
  const navigate = useNavigate();
  const grid = useRef<HTMLTableElement>(null);
  const now = new Date(); // ages refresh with the data (each refetch re-renders)
  const lines = matrixLines(stacks, entries, columns);
  // The environment's name is said where the column's tier does not already say it.
  const named = new Set(entries.filter((e) => e.env.name !== e.env.tier).map((e) => e.env.tier));

  const find = (ok: (e: EnvEntry) => boolean): [number, number] | null => {
    for (const [r, line] of lines.entries()) {
      const c = line.cells.findIndex((e) => e && ok(e));
      if (c >= 0) return [r, c];
    }
    return null;
  };
  const at = selected && find((e) => e.stack.name === selected.stack && e.env.name === selected.env);
  // The tab stop: the selected cell, else the first environment.
  const [r0, c0] = at ?? find(() => true) ?? [0, 0];

  // Browser Back from an env or a run: put focus (and the cell) back where the user left — the
  // selection survived in ?sel=. Once per mount, only when the cell exists.
  const restored = useRef(false);
  const selFound = !!at;
  useEffect(() => {
    if (!restoreFocus || restored.current || !selFound) return;
    restored.current = true;
    const cell = grid.current?.querySelector<HTMLElement>(`[data-cell="${r0}:${c0}"]`);
    cell?.focus({ preventScroll: true });
    cell?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [restoreFocus, selFound, r0, c0]);

  const focusCell = (r: number, c: number) => {
    const entry = lines[r]?.cells[c];
    if (!entry) return;
    onSelect({ stack: entry.stack.name, env: entry.env.name });
    requestAnimationFrame(() => grid.current?.querySelector<HTMLElement>(`[data-cell="${r}:${c}"]`)?.focus());
  };

  /** Up or down: the next environment of the tier. */
  const moveRow = (r: number, c: number, by: 1 | -1) => {
    for (let i = r + by; i >= 0 && i < lines.length; i += by) if (lines[i].cells[c]) return focusCell(i, c);
  };
  /** Left or right, from column `c` on: the stack's next environment, on this line or the nearest above. */
  const moveColumn = (r: number, c: number, by: 1 | -1) => {
    for (let j = c; j >= 0 && j < columns.length; j += by)
      for (let i = r; i >= r - lines[r].index; i--) if (lines[i].cells[j]) return focusCell(i, j);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTableElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // Position from the focused cell itself: the URL selection updates asynchronously, and fast key
    // repeats must not read a stale one.
    const cell = (e.target as HTMLElement)
      .closest<HTMLElement>("[data-cell]")
      ?.dataset.cell?.split(":")
      .map(Number);
    const [r, c] = cell && cell.length === 2 ? cell : [r0, c0];
    const entry = lines[r]?.cells[c];
    if (!entry) return;
    const run = entry.summary.primary;
    const actions: Record<string, (() => void) | undefined> = {
      ArrowLeft: () => moveColumn(r, c - 1, -1),
      h: () => moveColumn(r, c - 1, -1),
      ArrowRight: () => moveColumn(r, c + 1, 1),
      l: () => moveColumn(r, c + 1, 1),
      ArrowUp: () => moveRow(r, c, -1),
      k: () => moveRow(r, c, -1),
      ArrowDown: () => moveRow(r, c, 1),
      j: () => moveRow(r, c, 1),
      Home: () => moveColumn(r, 0, 1),
      End: () => moveColumn(r, columns.length - 1, -1),
      Enter: () => navigate(envHref(entry.stack.name, entry.env.name)),
      r: run ? () => navigate(`/runs/${run.id}`) : undefined,
      s: onToggleCascade,
      Escape: cascadeOn ? onToggleCascade : undefined,
    };
    const act = actions[e.key];
    if (!act) return;
    e.preventDefault();
    act();
  };

  return (
    // Its own scroll box, both ways: the header row and the stack names stay in sight, and the details
    // of the selected cell stay under it. The scroll padding keeps a focused cell clear of both.
    <div className="max-h-[70dvh] max-w-full scroll-pt-12 scroll-pl-60 overflow-auto rounded-base border border-line bg-surface xl:scroll-pl-96">
      <table
        ref={grid}
        role="grid"
        aria-label="Stacks by tier"
        aria-rowcount={lines.length + 1}
        onKeyDown={onKeyDown}
        className="w-full border-separate border-spacing-0 text-left"
      >
        <thead>
          <tr role="row">
            <th
              role="columnheader"
              scope="col"
              className="eyebrow sticky top-0 left-0 z-30 border-b border-line bg-surface px-4 py-3 font-medium text-muted"
            >
              Stack
            </th>
            {columns.map((c) => (
              <th
                key={c}
                role="columnheader"
                scope="col"
                className="eyebrow sticky top-0 z-20 border-b border-line bg-surface px-4 py-3 font-medium text-muted"
              >
                <span className="text-[14px] text-primary">{c}</span>
                {fourEyesTiers.has(c) && <span className="ml-2">four-eyes</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lines.map(({ stack: s, index, of, cells }, r) => {
            const lastStack = r + of - index === lines.length;
            return (
              <tr key={`${s.id}:${index}`} role="row">
                {index === 0 && (
                  <th
                    role="rowheader"
                    scope="row"
                    rowSpan={of}
                    className={cn(
                      "sticky left-0 z-10 max-w-60 border-line bg-surface px-4 py-2.5 text-left align-top text-[14px] font-medium break-words xl:max-w-96",
                      !lastStack && "border-b",
                    )}
                  >
                    {s.name}
                  </th>
                )}
                {cells.map((entry, ci) => {
                  // A tier with fewer environments than the stack has lines: its last cell spans the rest.
                  if (!entry && index > 0) return null;
                  const last = index === of - 1 || !lines[r + 1].cells[ci];
                  const isSel = !!at && r === r0 && ci === c0;
                  const step = entry && downstream.get(entry.env.id);
                  return (
                    <td
                      key={columns[ci]}
                      role="gridcell"
                      rowSpan={last ? of - index : 1}
                      data-cell={entry && `${r}:${ci}`}
                      tabIndex={entry && (r === r0 && ci === c0 ? 0 : -1)}
                      aria-selected={entry && isSel}
                      aria-label={entry ? cellLabel(entry) : `${s.name} has no ${columns[ci]} environment`}
                      onFocus={() => entry && !isSel && onSelect({ stack: s.name, env: entry.env.name })}
                      onClick={() => entry && onSelect({ stack: s.name, env: entry.env.name })}
                      onDoubleClick={() => entry && navigate(envHref(s.name, entry.env.name))}
                      // The global :focus-visible ring, drawn inside the cell so the scroll container does not clip it.
                      className={cn(
                        "border-line px-2 py-1 align-top focus-visible:-outline-offset-2",
                        entry && "cursor-pointer",
                        last && !lastStack && "border-b",
                      )}
                    >
                      {entry ? (
                        <EnvCell
                          summary={entry.summary}
                          name={named.has(entry.env.tier) ? entry.env.name : undefined}
                          needsYou={!!entry.rights?.needsYou}
                          selected={isSel}
                          downstream={step?.likelihood}
                          now={now}
                        />
                      ) : (
                        <span className="block px-2 py-1.5 font-data text-[13px] text-muted">—</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** What a screen reader hears on a cell: env, state in words, plan, age, modifiers. */
export function cellLabel(entry: EnvEntry): string {
  const { summary, stack, env } = entry;
  const run = summary.primary;
  const parts = [`${stack.name} / ${env.name}`];
  if (!run) parts.push("never run");
  else {
    parts.push(lookOf(run.state, summary.outcome).label.toLowerCase());
    if (run.state === "unconfirmed")
      parts.push(
        entry.rights?.blockedForAll.length
          ? "apply blocked"
          : entry.rights?.needsYou
            ? "needs your decision"
            : "waiting on someone",
      );
    const c = planCounts(run);
    if (c && run.state === "unconfirmed") parts.push(`plan ${formatCounts(c)}`);
    parts.push(`${age(run.finished_at ?? run.created_at)} ago`);
  }
  const m = summary.modifiers;
  if (m.mocked) parts.push("mocked");
  if (m.fallback) parts.push("fallback secret");
  if (m.stale) parts.push("branch ahead");
  if (m.drift) parts.push(m.drift === "error" ? "drift check failed" : "drifted");
  if (m.outOfBand) parts.push("state changed outside Stackd");
  if (m.locked) parts.push("locked");
  if (m.pr) parts.push("pull-request plan active");
  return parts.join(", ");
}
