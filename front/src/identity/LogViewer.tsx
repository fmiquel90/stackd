import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import {
  ArrowDown,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Download,
  Maximize2,
  Minimize2,
  X,
} from "lucide-react";
import type { LogChunk } from "@/api/types";
import { LogModelBuilder, type LogLine, type LogModel, type LogRow, type LogSection } from "@/lib/logModel";
import { formatDuration } from "@/lib/time";
import { Button } from "@/ui/Button";
import { Input } from "@/ui/primitives";
import { cn } from "@/ui/cn";
import { AnsiText, stripAnsi } from "./Ansi";

// The log viewer (DESIGN §5.3): virtualized, sections per phase and hook, line anchors, follow-tail,
// search, first error, timestamps / wrap / full screen. Shortcuts apply while the viewer has focus.

/** The log model of a chunk list that grows by appending: each update processes only new chunks. */
export function useLogModel(chunks: LogChunk[]): LogModel {
  const [builder] = useState(() => new LogModelBuilder());
  return useMemo(() => builder.update(chunks), [builder, chunks]);
}

// A line's searchable text, ANSI stripped once per line rather than on every keystroke or chunk.
const searchTexts = new WeakMap<LogLine, string>();
function searchText(line: LogLine): string {
  let text = searchTexts.get(line);
  if (text === undefined) {
    text = stripAnsi(line.msg).toLowerCase();
    searchTexts.set(line, text);
  }
  return text;
}

export interface LogViewerProps {
  chunks: LogChunk[];
  /** The run is live: follow the tail by default. */
  live: boolean;
  /** Hook names whose check failed — their section header says so. */
  failedHooks?: string[];
  /** `phase.n` line to scroll to and highlight (from `?line=`); followed when it changes. */
  initialLine?: string | null;
  /** `initialLine` is an explicit request (a `?line=` deep link, "Jump to first error"): scrolling to
   * it also brings the viewer into the page's view. Not for the automatic first error of a failed run. */
  revealPage?: boolean;
  /** The line "First error" / `e` jumps to: the first `Error:` line, else the failing hook's section
   * (the page knows both). Defaults to the first `Error:` line. */
  errorLine?: string | null;
  /** Changing it scrolls to `initialLine` again, page included (a repeated "Jump to first error"). */
  revealKey?: number;
  /** Called when a line number is clicked (the page writes `?line=` and copies the URL). */
  onLineLink?: (id: string) => void;
  /** Rendered under a line (inline review threads, SPECS §16). */
  renderAfterLine?: (line: LogLine) => ReactNode;
  /** Hover action on a line (e.g. comment on it). */
  lineAction?: (line: LogLine) => ReactNode;
  /** Height of the scroll area (the run page fills the viewport). */
  className?: string;
  /** Marks the search field so a page shortcut (`/`) can focus it. */
  searchId?: string;
  /** The first fetch is still in flight (or being retried): say so instead of "waiting for lines". */
  loading?: boolean;
}

export function LogViewer({
  chunks,
  live,
  failedHooks = [],
  initialLine,
  revealPage: revealPageProp,
  errorLine,
  revealKey,
  onLineLink,
  renderAfterLine,
  lineAction,
  className,
  searchId,
  loading,
}: LogViewerProps) {
  const model = useLogModel(chunks);
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const [timestamps, setTimestamps] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [full, setFull] = useState(false);
  const [following, setFollowing] = useState(live && !initialLine);
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState(0);
  // The line to scroll to and highlight. `n` counts requests (the same line can be asked again);
  // `page`: an explicit jump, which scrolls the page too.
  const [jump, setJump] = useState<{ id: string; n: number; page: boolean } | null>(
    initialLine ? { id: initialLine, n: 1, page: !!revealPageProp } : null,
  );
  const target = jump?.id ?? null;
  const [seenCount, setSeenCount] = useState(model.lines.length);
  const ref = useRef<VirtuosoHandle>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const errorId = errorLine ?? (model.firstError >= 0 ? model.lines[model.firstError].id : null);

  const failedSet = useMemo(() => new Set(failedHooks.map((h) => `hook:${h}`)), [failedHooks]);

  const items = useMemo(() => {
    if (!collapsed.size) return model.rows;
    const out: LogRow[] = [];
    for (const section of model.sections) {
      const header = section.start + section.index;
      out.push(model.rows[header]);
      if (!collapsed.has(section.index)) {
        for (let i = header + 1; i <= header + section.count; i++) out.push(model.rows[i]);
      }
    }
    return out;
  }, [model, collapsed]);

  const indexOfLine = (id: string) => items.findIndex((it) => it.kind === "line" && it.line.id === id);

  const hits = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [] as string[];
    return model.lines.filter((l) => searchText(l).includes(q)).map((l) => l.id);
  }, [model, query]);

  /** Expand the line's section if collapsed (pure: returns the next set, or the same one). */
  const expandFor = (c: Set<number>, id: string) => {
    const line = model.lines.find((l) => l.id === id);
    if (!line || !c.has(line.sectionIndex)) return c;
    const n = new Set(c);
    n.delete(line.sectionIndex);
    return n;
  };
  const reveal = (id: string, page = false) => {
    setCollapsed((c) => expandFor(c, id));
    setFollowing(false);
    setJump((j) => ({ id, n: (j?.n ?? 0) + 1, page }));
  };

  // A new `?line=` while mounted (a rail segment, "Jump to first error" with the Logs tab already
  // open, a pasted link), or the same one asked again (`revealKey`): follow it. Adjusted during
  // render, from the props, rather than in an effect.
  const [seen, setSeen] = useState({ line: initialLine ?? null, key: revealKey });
  if (seen.line !== (initialLine ?? null) || seen.key !== revealKey) {
    const again = seen.key !== revealKey;
    setSeen({ line: initialLine ?? null, key: revealKey });
    if (initialLine && (again || seen.line !== initialLine)) {
      setCollapsed((c) => expandFor(c, initialLine));
      setFollowing(false);
      setJump((j) => ({ id: initialLine, n: (j?.n ?? 0) + 1, page: again || !!revealPageProp }));
    }
  }

  // Scroll to the target once it is in the item list (after an expand, or on mount) — once per
  // request: later chunks must not pull the view back to it. An explicit jump also scrolls the page,
  // so the line is on screen and not only inside a viewer sitting below the fold.
  const done = useRef(0);
  useEffect(() => {
    if (!jump || done.current === jump.n) return;
    const i = indexOfLine(jump.id);
    if (i < 0) return;
    ref.current?.scrollToIndex({ index: i, align: "center" });
    done.current = jump.n;
    if (jump.page) rootRef.current?.scrollIntoView?.({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump, items]);

  const newLines = following ? 0 : Math.max(0, model.lines.length - seenCount);

  const step = (dir: 1 | -1) => {
    if (!hits.length) return;
    const next = (hit + dir + hits.length) % hits.length;
    setHit(next);
    reveal(hits[next]);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Fields inside the viewer (search box, inline comment composers) own their keystrokes.
    const el = e.target as HTMLElement;
    const typing = el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
    if (typing || e.metaKey || e.ctrlKey || e.altKey) {
      if ((e.metaKey || e.ctrlKey) && e.key === "f") {
        e.preventDefault();
        searchRef.current?.focus();
      }
      return;
    }
    const k = e.key;
    // Keys the viewer consumes are marked handled so global shortcuts skip them.
    if (["/", "f", "t", "w", "e", "n", "N"].includes(k)) e.preventDefault();
    if (k === "/") {
      searchRef.current?.focus();
    } else if (k === "f") setFull((v) => !v);
    else if (k === "t") setTimestamps((v) => !v);
    else if (k === "w") setWrap((v) => !v);
    else if (k === "e" && errorId) reveal(errorId, true);
    else if (k === "n") step(1);
    else if (k === "N") step(-1);
    else if (k === "Escape" && full) setFull(false);
  };

  const download = () => {
    const text = model.lines
      .map((l) => `${l.t} ${l.phase}${l.section ? `/${l.section}` : ""} ${stripAnsi(l.msg)}`)
      .join("\n");
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "run.log";
    a.click();
    URL.revokeObjectURL(url);
  };

  const currentHit = hits[hit];

  return (
    // A scrollable region must be focusable for keyboard users (WCAG 2.1.1), and the viewer's shortcuts
    // (DESIGN §4.3) apply while focus is inside it — hence a focusable region with a key handler.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={rootRef}
      role="region"
      aria-label="Run logs"
      tabIndex={0}
      onKeyDown={onKeyDown}
      className={cn(
        // Scroll margins: the sticky decision bar (≥ 768 px) and the docked action bar (phone).
        "flex scroll-mt-40 scroll-mb-4 flex-col overflow-hidden rounded-base border border-line bg-sunken max-md:scroll-mb-36",
        full ? "fixed inset-0 z-50 rounded-none border-0" : className,
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-surface px-2.5 py-2">
        <Input
          ref={searchRef}
          type="search"
          value={query}
          data-search={searchId}
          aria-label="Search the logs"
          placeholder="Search logs ( / )"
          onChange={(e) => {
            setQuery(e.target.value);
            setHit(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") step(e.shiftKey ? -1 : 1);
            if (e.key === "Escape") setQuery("");
          }}
          className="h-8 w-56 max-sm:w-full max-sm:min-w-0 max-sm:basis-full"
        />
        {query && (
          <span className="flex items-center gap-1 text-[13px] text-muted tabular-nums" aria-live="polite">
            {hits.length ? `${hit + 1}/${hits.length}` : "0 matches"}
            <button
              type="button"
              aria-label="Previous match"
              className="rounded-base p-0.5 hover:bg-raised"
              onClick={() => step(-1)}
            >
              <ChevronUp size={14} aria-hidden />
            </button>
            <button
              type="button"
              aria-label="Next match"
              className="rounded-base p-0.5 hover:bg-raised"
              onClick={() => step(1)}
            >
              <ChevronDown size={14} aria-hidden />
            </button>
          </span>
        )}
        <span className="flex-1" />
        {errorId && (
          <Button
            size="sm"
            variant="secondary"
            title="Shortcut: e"
            aria-keyshortcuts="e"
            onClick={() => reveal(errorId, true)}
          >
            <span className="text-st-failed" aria-hidden>
              ✕
            </span>
            {model.errorCount > 0 ? `First error (${model.errorCount})` : "Failing hook"}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          title="Shortcut: t"
          aria-keyshortcuts="t"
          aria-pressed={timestamps}
          className="aria-pressed:bg-raised"
          onClick={() => setTimestamps((v) => !v)}
        >
          Timestamps
        </Button>
        <Button
          size="sm"
          variant="ghost"
          title="Shortcut: w"
          aria-keyshortcuts="w"
          aria-pressed={wrap}
          className="aria-pressed:bg-raised"
          onClick={() => setWrap((v) => !v)}
        >
          Wrap
        </Button>
        <Button size="sm" variant="ghost" onClick={download} icon={<Download size={13} aria-hidden />}>
          Save
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setFull((v) => !v)}
          title="Shortcut: f"
          aria-keyshortcuts="f"
          icon={full ? <Minimize2 size={13} aria-hidden /> : <Maximize2 size={13} aria-hidden />}
        >
          {full ? "Exit full screen" : "Full screen"}
        </Button>
        {full && (
          <button
            type="button"
            aria-label="Close full screen"
            className="rounded-base p-1 hover:bg-raised"
            onClick={() => setFull(false)}
          >
            <X size={16} aria-hidden />
          </button>
        )}
      </div>

      <div className="relative min-h-0 flex-1">
        {model.lines.length === 0 ? (
          <p className="p-4 text-[14px] text-muted">
            {loading
              ? "Loading the logs…"
              : live
                ? "Waiting for the first log lines…"
                : "No logs for this run."}
          </p>
        ) : (
          <Virtuoso
            ref={ref}
            style={{ height: "100%" }}
            data={items}
            followOutput={following ? "auto" : false}
            // Open at the target line (deep link, first error), the tail when following, else the top.
            initialTopMostItemIndex={
              following
                ? items.length - 1
                : target && indexOfLine(target) >= 0
                  ? { index: indexOfLine(target), align: "center" }
                  : 0
            }
            atBottomStateChange={(atBottom) => {
              if (atBottom) {
                setFollowing(live);
                setSeenCount(model.lines.length);
              } else if (following) {
                setFollowing(false);
                setSeenCount(model.lines.length);
              }
            }}
            computeItemKey={(_, it) => (it.kind === "section" ? `s${it.index}` : it.line.id)}
            itemContent={(_, it) =>
              it.kind === "section" ? (
                <SectionHeader
                  section={model.sections[it.index]}
                  collapsed={collapsed.has(it.index)}
                  failedHooks={failedSet}
                  onToggle={() =>
                    setCollapsed((c) => {
                      const n = new Set(c);
                      if (n.has(it.index)) n.delete(it.index);
                      else n.add(it.index);
                      return n;
                    })
                  }
                />
              ) : (
                <Line
                  line={it.line}
                  wrap={wrap}
                  timestamps={timestamps}
                  targeted={it.line.id === target}
                  hit={it.line.id === currentHit}
                  query={query.trim()}
                  onLink={onLineLink}
                  action={lineAction?.(it.line)}
                  after={renderAfterLine?.(it.line)}
                />
              )
            }
          />
        )}
        {newLines > 0 && live && (
          <Button
            size="sm"
            variant="primary"
            className="absolute right-4 bottom-3"
            icon={<ArrowDown size={13} aria-hidden />}
            onClick={() => {
              setFollowing(true);
              setSeenCount(model.lines.length);
              ref.current?.scrollToIndex({ index: items.length - 1, align: "end" });
            }}
          >
            Resume following ({newLines} new line{newLines > 1 ? "s" : ""})
          </Button>
        )}
      </div>
    </div>
  );
}

function SectionHeader({
  section,
  collapsed,
  failedHooks,
  onToggle,
}: {
  section: LogSection;
  collapsed: boolean;
  failedHooks: Set<string>;
  onToggle: () => void;
}) {
  const failed = section.hasError || (section.section !== null && failedHooks.has(section.section));
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      className="flex w-full items-center gap-2 border-y border-line bg-surface px-2.5 py-1.5 text-left text-[14px] hover:bg-raised"
    >
      <Chevron size={14} strokeWidth={1.5} aria-hidden className="text-muted" />
      <span className="font-semibold">{section.title}</span>
      <span className="text-[13px] text-muted tabular-nums">
        {section.count} line{section.count > 1 ? "s" : ""}
        {section.durationSeconds !== null ? ` · ${formatDuration(section.durationSeconds)}` : ""}
      </span>
      {failed && (
        <span className="ml-auto text-[13px] font-medium text-st-failed">
          <span aria-hidden>✕ </span>Failed
        </span>
      )}
    </button>
  );
}

function Line({
  line,
  wrap,
  timestamps,
  targeted,
  hit,
  query,
  onLink,
  action,
  after,
}: {
  line: LogLine;
  wrap: boolean;
  timestamps: boolean;
  targeted: boolean;
  hit: boolean;
  query: string;
  onLink?: (id: string) => void;
  action?: ReactNode;
  after?: ReactNode;
}) {
  const matched = query && searchText(line).includes(query.toLowerCase());
  return (
    <div id={`L-${line.id}`}>
      <div
        className={cn(
          // 24 px rows: the line-number and comment targets meet WCAG 2.5.8 with any pointer.
          "group flex items-start font-data text-[13px] leading-6",
          targeted && "bg-raised outline outline-1 -outline-offset-1 outline-ring",
          hit && !targeted && "bg-raised",
          line.isError && "border-l-2 border-st-failed",
          !line.isError && "border-l-2 border-transparent",
        )}
      >
        <button
          type="button"
          onClick={() => onLink?.(line.id)}
          aria-label={`Link to line ${line.id}`}
          className="w-14 shrink-0 pr-2 text-right text-muted select-none hover:text-primary"
        >
          {line.n}
        </button>
        {timestamps && <span className="w-[4.5rem] shrink-0 pr-3 text-muted select-none">{line.t}</span>}
        <span
          className={cn("min-w-0 flex-1 pr-2", wrap ? "break-words whitespace-pre-wrap" : "whitespace-pre")}
        >
          <AnsiText text={line.msg || " "} query={matched ? query : undefined} />
        </span>
        {action && (
          <span className="relative shrink-0 pr-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
            {action}
          </span>
        )}
      </div>
      {after}
    </div>
  );
}
