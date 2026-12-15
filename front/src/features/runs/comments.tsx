import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CornerDownRight } from "lucide-react";
import { comments, users } from "@/api/resources";
import type { CommentAnchor, MentionableUser, RunComment } from "@/api/types";
import { Button } from "@/ui/Button";
import { Badge, RelativeTime } from "@/ui/primitives";
import { cn } from "@/ui/cn";

// Plan-review threads (SPECS §16): general, resource-anchored (PlanDiff) or line-anchored (logs).
// Advisory: open threads never gate the confirm (SPECS §16.4), so their counter is neutral.

const localPart = (email: string) => email.split("@")[0];
const MENTION_RE = /(^|\s)@([\w.+-]*)$/;

export const isRoot = (c: RunComment) => c.parent_id == null;

/** The post shortcut as the platform writes it: ⌘↵ on Apple systems, Ctrl+Enter elsewhere. */
export function postShortcut(): string {
  const nav = typeof navigator === "undefined" ? null : navigator;
  const platform =
    (nav as (Navigator & { userAgentData?: { platform?: string } }) | null)?.userAgentData?.platform ??
    nav?.platform ??
    "";
  return /mac|iphone|ipad|ipod/i.test(platform) ? "⌘↵" : "Ctrl+Enter";
}

/** Key of a log line anchor: chunk-relative index, so phase + seq + line identifies it. */
export const lineKey = (phase: string, seq: number, line: number) => `${phase}|${seq}|${line}`;

export function commentLineKey(c: RunComment): string | null {
  const a = c.anchor;
  if (!a || a.kind !== "plan_line" || a.phase == null || a.seq == null || a.line_start == null) return null;
  return lineKey(a.phase, a.seq, a.line_start);
}

function AnchorChip({ anchor, href }: { anchor: CommentAnchor; href?: string | null }) {
  const label =
    anchor.kind === "resource"
      ? `${anchor.address}${anchor.action ? ` (${anchor.action})` : ""}`
      : `${anchor.phase}#${anchor.seq} L${anchor.line_start}${
          anchor.line_end && anchor.line_end !== anchor.line_start ? `–${anchor.line_end}` : ""
        }`;
  return (
    <div className="mb-2 flex items-center gap-1.5 rounded-base bg-sunken px-2.5 py-1.5 font-data text-[12px]">
      <CornerDownRight size={12} strokeWidth={1.75} aria-hidden className="text-muted" />
      {href ? (
        <Link
          to={href}
          className="link"
          aria-label={`Go to ${anchor.kind === "resource" ? "resource" : "line"} ${label}`}
        >
          {label}
        </Link>
      ) : (
        <span>{label}</span>
      )}
      {anchor.snippet && <span className="truncate text-muted"> · {anchor.snippet}</span>}
    </div>
  );
}

export function CommentComposer({
  runId,
  parentId,
  anchor,
  placeholder,
  autoFocus,
  initialBody = "",
  onPosted,
  onCancel,
}: {
  runId: string;
  parentId?: string;
  anchor?: CommentAnchor | null;
  placeholder: string;
  autoFocus?: boolean;
  /** Prefilled text (e.g. "Ask for review"); a trailing `@` opens the mention list. */
  initialBody?: string;
  onPosted?: () => void;
  onCancel?: () => void;
}) {
  const qc = useQueryClient();
  const [body, setBody] = useState(initialBody);
  const ta = useRef<HTMLTextAreaElement>(null);
  // @mention autocomplete inserts @<local-part>, matching the server-side mention parser.
  const [query, setQuery] = useState<string | null>(() => {
    const m = initialBody.match(MENTION_RE);
    return m ? m[2].toLowerCase() : null;
  });
  // A prefilled body: the caret goes to its end, where the mention is to be typed.
  useEffect(() => {
    if (!initialBody || !ta.current) return;
    ta.current.focus();
    ta.current.setSelectionRange(initialBody.length, initialBody.length);
  }, [initialBody]);
  const [active, setActive] = useState(0);
  const directory = useQuery({
    queryKey: ["mentionable"],
    queryFn: users.mentionable,
    staleTime: 5 * 60_000,
  });
  const post = useMutation({
    mutationFn: () => comments.create(runId, { body, anchor: anchor ?? null, parent_id: parentId }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["run-comments", runId] });
      setBody("");
      onPosted?.();
    },
  });

  const matches: MentionableUser[] =
    query === null
      ? []
      : (directory.data ?? [])
          .filter(
            (u) =>
              localPart(u.email).toLowerCase().startsWith(query) ||
              (u.display_name?.toLowerCase().includes(query) ?? false),
          )
          .slice(0, 6);

  const onType = (value: string, caret: number) => {
    setBody(value);
    const m = value.slice(0, caret).match(MENTION_RE);
    setQuery(m ? m[2].toLowerCase() : null);
    setActive(0);
  };

  const insert = (u: MentionableUser) => {
    const caret = ta.current?.selectionStart ?? body.length;
    const m = body.slice(0, caret).match(MENTION_RE);
    if (!m) return;
    const start = caret - m[2].length - 1;
    const ins = `@${localPart(u.email)} `;
    setBody(body.slice(0, start) + ins + body.slice(caret));
    setQuery(null);
    requestAnimationFrame(() => {
      ta.current?.focus();
      ta.current?.setSelectionRange(start + ins.length, start + ins.length);
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && body.trim()) {
      e.preventDefault();
      post.mutate();
      return;
    }
    if (query === null || matches.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % matches.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i - 1 + matches.length) % matches.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      insert(matches[active]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setQuery(null);
    }
  };

  return (
    <form
      className="flex items-end gap-2 max-sm:flex-wrap max-sm:justify-end"
      onSubmit={(e) => {
        e.preventDefault();
        if (body.trim()) post.mutate();
      }}
    >
      <div className="relative flex-1 max-sm:basis-full">
        <textarea
          ref={ta}
          value={body}
          aria-label={placeholder}
          onChange={(e) => onType(e.target.value, e.target.selectionStart ?? e.target.value.length)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          rows={parentId ? 1 : 2}
          autoFocus={autoFocus}
          className="block w-full rounded-base border border-control bg-base px-3 py-2 text-[14px] text-primary placeholder:text-muted max-md:text-[16px]"
        />
        {query !== null && matches.length > 0 && (
          <ul
            role="listbox"
            aria-label="Mention"
            className="absolute bottom-full left-0 z-50 mb-1 w-64 rounded-base border border-control bg-raised p-1"
          >
            {matches.map((u, i) => (
              <li key={u.id} role="option" aria-selected={i === active}>
                <button
                  type="button"
                  // onMouseDown (not onClick) so it fires before the textarea blur.
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insert(u);
                  }}
                  className={cn(
                    "flex w-full flex-col items-start rounded-base px-2.5 py-1.5 text-left text-[14px]",
                    i === active && "bg-surface",
                  )}
                >
                  <span className="font-medium">@{localPart(u.email)}</span>
                  {u.display_name && <span className="text-[13px] text-muted">{u.display_name}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <Button type="submit" variant="primary" disabled={!body.trim()} loading={post.isPending}>
        {parentId ? "Reply" : "Comment"}
      </Button>
      {onCancel && (
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      )}
    </form>
  );
}

export function CommentThread({
  runId,
  root,
  replies,
  meId,
  hideAnchor,
  anchorHref,
}: {
  runId: string;
  root: RunComment;
  replies: RunComment[];
  meId: string | undefined;
  hideAnchor?: boolean;
  /** Where the thread's anchor is on the page (the resource in the plan, the log line). */
  anchorHref?: (anchor: CommentAnchor) => string | null;
}) {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: ["run-comments", runId] });
  const resolve = useMutation({
    mutationFn: () => comments.update(runId, root.id, { resolved: !root.resolved }),
    onSuccess: invalidate,
  });
  const remove = useMutation({
    mutationFn: (cid: string) => comments.remove(runId, cid),
    onSuccess: invalidate,
  });
  const [replying, setReplying] = useState(false);

  const line = (c: RunComment) => (
    <div key={c.id} className="flex items-start justify-between gap-2 text-[14px]">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[13px]">
          <span className="font-medium">{c.author_email ?? "unknown"}</span>{" "}
          <span className="text-muted">
            · <RelativeTime value={c.created_at} />
            {c.edited_at ? " (edited)" : ""}
          </span>
        </span>
        <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{c.body}</div>
      </div>
      {c.author_user_id === meId && (
        <Button size="sm" variant="ghost" onClick={() => remove.mutate(c.id)} loading={remove.isPending}>
          Delete
        </Button>
      )}
    </div>
  );

  return (
    <div
      className={cn(
        "rounded-base border bg-surface px-4 py-3",
        root.resolved ? "border-dashed border-line" : "border-line",
      )}
    >
      {!hideAnchor && root.anchor && <AnchorChip anchor={root.anchor} href={anchorHref?.(root.anchor)} />}
      <div className="mb-1.5 flex items-center gap-2">
        {root.resolved ? <Badge glyph="✓">Resolved</Badge> : <Badge>Open</Badge>}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          onClick={() => resolve.mutate()}
          loading={resolve.isPending}
        >
          {root.resolved ? "Reopen" : "Resolve"}
        </Button>
      </div>
      <div className={cn("flex flex-col gap-3", root.resolved && "text-muted")}>
        {line(root)}
        {replies.map((r) => (
          <div key={r.id} className="ml-1 border-l-2 border-line pl-3">
            {line(r)}
          </div>
        ))}
      </div>
      {replying ? (
        <div className="mt-3">
          <CommentComposer
            runId={runId}
            parentId={root.id}
            placeholder="Reply…"
            autoFocus
            onPosted={() => setReplying(false)}
            onCancel={() => setReplying(false)}
          />
        </div>
      ) : (
        <Button size="sm" variant="ghost" className="mt-1.5 -ml-3" onClick={() => setReplying(true)}>
          Reply
        </Button>
      )}
    </div>
  );
}

/** The Discussion tab: general and resource-anchored threads; line threads live inline in the logs. */
export function Discussion({
  runId,
  threads,
  meId,
  anchorHref,
  draft,
  onDraftDone,
}: {
  runId: string;
  threads: RunComment[];
  meId?: string;
  anchorHref?: (anchor: CommentAnchor) => string | null;
  /** Prefilled new thread ("Ask for review"): the composer opens with it, focused. */
  draft?: string | null;
  onDraftDone?: () => void;
}) {
  const general = threads.filter((c) => isRoot(c) && commentLineKey(c) === null);
  const lineThreads = threads.filter((c) => isRoot(c) && commentLineKey(c) !== null);
  const repliesOf = (id: string) => threads.filter((c) => c.parent_id === id);
  return (
    <div className="flex max-w-[860px] flex-col gap-3">
      <CommentComposer
        key={draft ?? ""}
        runId={runId}
        placeholder={`Start a thread on this run… (${postShortcut()} to post)`}
        initialBody={draft ?? ""}
        autoFocus={!!draft}
        onPosted={onDraftDone}
      />
      {general.map((root) => (
        <CommentThread
          key={root.id}
          runId={runId}
          root={root}
          replies={repliesOf(root.id)}
          meId={meId}
          anchorHref={anchorHref}
        />
      ))}
      {lineThreads.length > 0 && (
        <>
          <h3 className="mt-3 text-section font-semibold">On log lines</h3>
          {lineThreads.map((root) => (
            <CommentThread
              key={root.id}
              runId={runId}
              root={root}
              replies={repliesOf(root.id)}
              meId={meId}
              anchorHref={anchorHref}
            />
          ))}
        </>
      )}
      {general.length + lineThreads.length === 0 && (
        <p className="text-muted">
          No discussion yet. Comment on a resource from the Plan tab, or on a line from the Logs tab.
        </p>
      )}
    </div>
  );
}
