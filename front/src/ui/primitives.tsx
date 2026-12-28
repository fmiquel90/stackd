import {
  cloneElement,
  forwardRef,
  isValidElement,
  useEffect,
  useId,
  useRef,
  useState,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type RefObject,
  type SelectHTMLAttributes,
  type TdHTMLAttributes,
  type ThHTMLAttributes,
} from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { Check, ChevronRight, Copy, TriangleAlert, Info, X, CircleSlash, ExternalLink } from "lucide-react";
import { cn } from "./cn";
import { Tooltip } from "./overlays";
import { docsUrl, type DocTopic } from "@/lib/docs";
import { isoLocal, relative } from "@/lib/time";

// Small token-based primitives (DESIGN §8 inventory). No inline colour, no opacity for meaning.

/* ---------- Form controls ---------- */

// On phones: 44 px tall (touch target) and 16 px text, below which iOS zooms into a focused field.
const CONTROL =
  "h-9 rounded-base border border-control bg-base px-3 font-sans text-ui text-primary placeholder:text-muted disabled:cursor-not-allowed disabled:border-dashed disabled:text-muted max-md:h-11 max-md:text-[16px]";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...rest },
  ref,
) {
  return <input ref={ref} className={cn(CONTROL, className)} {...rest} />;
});

export const NativeSelect = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(
  function NativeSelect({ className, ...rest }, ref) {
    return <select ref={ref} className={cn(CONTROL, "pr-7", className)} {...rest} />;
  },
);

/** Native checkbox; the selection colour is the focus violet (DESIGN §3.1: selection, not state). */
export const Checkbox = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, "type">>(
  function Checkbox({ className, ...rest }, ref) {
    return (
      <input
        ref={ref}
        type="checkbox"
        className={cn("size-4 accent-ring max-md:size-5", className)}
        {...rest}
      />
    );
  },
);

export function Field({
  label,
  help,
  error,
  children,
}: {
  label: string;
  help?: ReactNode;
  /** What the API (or the form) found wrong with this field — glyph and words, not colour alone. */
  error?: string;
  children: ReactNode;
}) {
  const id = useId();
  // The help and the error describe the control; they stay out of its label (its accessible name).
  const described = [error && `${id}-error`, help && `${id}-help`].filter(Boolean).join(" ") || undefined;
  const control =
    described &&
    isValidElement<{ "aria-describedby"?: string; "aria-invalid"?: boolean }>(children) &&
    !children.props["aria-describedby"]
      ? cloneElement(children, {
          "aria-describedby": described,
          ...(error && children.props["aria-invalid"] === undefined ? { "aria-invalid": true } : {}),
        })
      : children;
  return (
    <div className="flex flex-col gap-1">
      <label className="flex flex-col gap-1">
        <span className="eyebrow text-muted">{label}</span>
        {control}
      </label>
      {error && (
        <span id={`${id}-error`} className="text-[13px] text-st-failed">
          <span aria-hidden>✕ </span>
          {error}
        </span>
      )}
      {help && (
        <span id={`${id}-help`} className="text-[13px] text-muted">
          {help}
        </span>
      )}
    </div>
  );
}

/* ---------- Tabs (Radix; the caller binds `value` to the URL) ---------- */

export const Tabs = TabsPrimitive.Root;
export const TabsContent = TabsPrimitive.Content;

/** Is there more to the right of a horizontal scroller, and does it scroll at all? Kept live. */
function useOverflowX(ref: RefObject<HTMLElement | null>): { scrolls: boolean; more: boolean } {
  const [state, setState] = useState({ scrolls: false, more: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const scrolls = el.scrollWidth > el.clientWidth + 1;
      const more = scrolls && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setState((s) => (s.scrolls === scrolls && s.more === more ? s : { scrolls, more }));
    };
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    for (const child of el.children) ro?.observe(child);
    return () => {
      el.removeEventListener("scroll", measure);
      ro?.disconnect();
    };
  }, [ref]);
  return state;
}

/** The right edge fades while there is more to scroll to (DESIGN §7, Responsive). */
const FADE_RIGHT = "[mask-image:linear-gradient(to_right,black_calc(100%-32px),transparent)]";

/**
 * A wide table on a narrow screen: it scrolls sideways in its own box, shows that it does, and —
 * only then — is a named, focusable region, so the keyboard can scroll it too (WCAG 2.1.1).
 */
export function ScrollX({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { scrolls, more } = useOverflowX(ref);
  return (
    <div
      ref={ref}
      className={cn("overflow-x-auto -outline-offset-2", more && FADE_RIGHT, className)}
      {...(scrolls ? { role: "region", "aria-label": label, tabIndex: 0 } : {})}
    >
      {children}
    </div>
  );
}

export function TabsList({ children, className }: { children: ReactNode; className?: string }) {
  // Tabs scroll horizontally on narrow screens (DESIGN §5.2): keep the active one in view — a deep
  // link to `?tab=discussion` at 390 px would otherwise select a tab the user cannot see. Scrolls the
  // list only (never the page, never the focus).
  const ref = useRef<HTMLDivElement>(null);
  const { more } = useOverflowX(ref);
  useEffect(() => {
    const list = ref.current;
    const active = list?.querySelector<HTMLElement>('[data-state="active"]');
    if (!list || !active || list.scrollWidth <= list.clientWidth) return;
    const a = active.getBoundingClientRect();
    const l = list.getBoundingClientRect();
    if (a.left < l.left) list.scrollLeft -= l.left - a.left + 16;
    else if (a.right > l.right) list.scrollLeft += a.right - l.right + 16;
  });
  return (
    <div className="relative">
      <TabsPrimitive.List
        ref={ref}
        className={cn("flex gap-1 overflow-x-auto border-b border-line", more && FADE_RIGHT, className)}
      >
        {children}
      </TabsPrimitive.List>
      {/* The fade alone can hide a whole tab: the chevron says there is one. */}
      {more && (
        <ChevronRight
          size={16}
          aria-hidden
          className="pointer-events-none absolute top-1/2 right-0 -translate-y-1/2 text-muted"
        />
      )}
    </div>
  );
}

export function TabsTrigger({ value, children }: { value: string; children: ReactNode }) {
  return (
    <TabsPrimitive.Trigger
      value={value}
      className={cn(
        "-mb-px flex shrink-0 items-center gap-1.5 border-b-2 border-transparent px-3 py-2 text-ui font-medium whitespace-nowrap text-muted max-md:min-h-11",
        "hover:text-primary data-[state=active]:border-ring data-[state=active]:text-primary",
      )}
    >
      {children}
    </TabsPrimitive.Trigger>
  );
}

/* ---------- Table ---------- */

export function Table({ className, ...rest }: HTMLAttributes<HTMLTableElement>) {
  return <table className={cn("w-full border-collapse text-left", className)} {...rest} />;
}

export function Th({ className, ...rest }: ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th
      className={cn(
        // v2.1: no filled header band — a quiet label row over a single rule (the base background
        // only so a sticky header still hides the rows scrolling under it).
        "eyebrow sticky top-0 border-b border-line bg-base px-3 py-2 font-medium text-muted",
        className,
      )}
      {...rest}
    />
  );
}

export function Td({ className, ...rest }: TdHTMLAttributes<HTMLTableCellElement>) {
  return <td className={cn("border-b border-line px-3 py-2.5 align-middle", className)} {...rest} />;
}

/* ---------- Badges ---------- */

export type Tone = "neutral" | "queued" | "running" | "decision" | "finished" | "failed" | "mock";

const TONE_TEXT: Record<Tone, string> = {
  neutral: "text-primary border-control",
  queued: "text-st-queued border-st-queued",
  running: "text-st-running border-st-running",
  decision: "text-st-decision border-st-decision",
  finished: "text-st-finished border-st-finished",
  failed: "text-st-failed border-st-failed",
  mock: "text-mocked border-mocked",
};

const TONE_SOLID: Record<Tone, string> = {
  neutral: "bg-primary text-onfill border-primary",
  queued: "bg-st-queued text-onfill border-st-queued",
  running: "bg-st-running text-onfill border-st-running",
  decision: "bg-st-decision text-onfill border-st-decision",
  finished: "bg-st-finished text-onfill border-st-finished",
  failed: "bg-st-failed text-onfill border-st-failed",
  mock: "bg-mocked text-onfill border-mocked",
};

/** Outlined (default) or solid badge; always a label, optionally a glyph (DESIGN §3.2). */
export function Badge({
  tone = "neutral",
  solid,
  glyph,
  children,
  className,
  title,
}: {
  tone?: Tone;
  solid?: boolean;
  glyph?: ReactNode;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span
      title={title}
      data-badge=""
      className={cn(
        // v2.1: no box. An outlined badge is just a coloured glyph + word; only the solid form (the
        // personal "needs you" signal) is a filled pill, so it is the one thing that stands out.
        "inline-flex h-6 shrink-0 items-center gap-1.5 text-[13px] leading-none font-medium whitespace-nowrap",
        solid ? cn("rounded-badge border px-2.5", TONE_SOLID[tone]) : TONE_TEXT[tone],
        className,
      )}
    >
      {glyph && (
        <span aria-hidden className="font-data text-[14px] leading-none">
          {glyph}
        </span>
      )}
      {children}
    </span>
  );
}

/* ---------- Banner ---------- */

export type BannerTone = "info" | "decision" | "failed" | "mock";

const BANNER: Record<BannerTone, { cls: string; icon: ReactNode }> = {
  info: {
    cls: "bg-raised border-transparent",
    icon: <Info size={16} strokeWidth={1.5} className="text-muted" aria-hidden />,
  },
  decision: {
    cls: "bg-tint-decision border-st-decision",
    icon: <TriangleAlert size={16} strokeWidth={1.5} className="text-st-decision" aria-hidden />,
  },
  failed: {
    cls: "bg-tint-failed border-st-failed",
    icon: <X size={16} strokeWidth={1.75} className="text-st-failed" aria-hidden />,
  },
  mock: {
    cls: "bg-tint-mock border-mocked",
    icon: <CircleSlash size={16} strokeWidth={1.5} className="text-mocked" aria-hidden />,
  },
};

export function Banner({
  tone = "info",
  title,
  children,
  action,
  icon,
  role,
  inline,
}: {
  tone?: BannerTone;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  role?: "status" | "alert";
  /** Title and body run on as one paragraph — for a one-sentence banner that should take one line. */
  inline?: boolean;
}) {
  const b = BANNER[tone];
  return (
    <div
      role={role}
      className={cn("flex flex-wrap items-start gap-x-3 gap-y-2 rounded-base border px-3 py-2", b.cls)}
    >
      <span className="mt-0.5 shrink-0">{icon ?? b.icon}</span>
      {inline ? (
        <p className="min-w-0 flex-1 basis-56">
          <span className="font-semibold">{title}</span>{" "}
          {children && <span className="text-primary">{children}</span>}
        </p>
      ) : (
        <div className="min-w-0 flex-1 basis-56">
          <div className="font-semibold">{title}</div>
          {children && <div className="mt-0.5 text-primary">{children}</div>}
        </div>
      )}
      {action && <div className="shrink-0 max-sm:ml-7">{action}</div>}
    </div>
  );
}

/* ---------- Help ---------- */

/**
 * A link into the user guide (DESIGN §7, Help). The text names the destination ("How four-eyes
 * works"), never "Learn more"; it opens in a new tab — the user is mid-task — and says so to
 * assistive tech. Never inside a <label> or a tooltip; at most one per block.
 */
export function HelpLink({
  topic,
  children,
  className,
}: {
  topic: DocTopic;
  children: ReactNode;
  className?: string;
}) {
  return (
    <a
      href={docsUrl(topic)}
      target="_blank"
      rel="noopener noreferrer"
      className={cn("link whitespace-nowrap", className)}
    >
      {children}
      <ExternalLink size={12} aria-hidden className="ml-0.5 inline align-[-1px]" />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/* ---------- Data bits ---------- */

export function Kbd({ children }: { children: ReactNode }) {
  return (
    // Inherits the surrounding text colour so it stays legible on filled buttons (amber, red, primary).
    // Visual hint only: the control carries the shortcut in aria-keyshortcuts (not in its name).
    <kbd
      aria-hidden
      className="inline-flex h-5 min-w-5 items-center justify-center rounded-badge border border-current px-1 font-data text-[12px] font-normal"
    >
      {children}
    </kbd>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden className={cn("block rounded-base bg-raised", className)} />;
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-base bg-surface px-5 py-6">
      <div className="text-section font-semibold">{title}</div>
      {children && <div className="text-muted">{children}</div>}
      {action}
    </div>
  );
}

/** Copy-to-clipboard icon button (non-destructive tool: icon allowed, with aria-label + tooltip). */
export function CopyButton({ value, label }: { value: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <Tooltip content={done ? "Copied" : label}>
      <button
        type="button"
        aria-label={label}
        // A small glyph with a 44 px hit area on touch screens (DESIGN §7).
        className="relative inline-flex h-6 w-6 items-center justify-center rounded-base text-muted pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5 hover:bg-raised hover:text-primary"
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 1200);
          });
        }}
      >
        {done ? (
          <Check size={13} strokeWidth={1.75} aria-hidden />
        ) : (
          <Copy size={13} strokeWidth={1.5} aria-hidden />
        )}
      </button>
    </Tooltip>
  );
}

/** A commit SHA, short and mono, full value on hover and copyable. */
export function Sha({ value, copy }: { value: string | null; copy?: boolean }) {
  if (!value) return <span className="font-data text-muted">—</span>;
  return (
    <span className="inline-flex items-center gap-0.5">
      <span className="font-data" title={value}>
        {value.slice(0, 7)}
      </span>
      {copy && <CopyButton value={value} label="Copy commit SHA" />}
    </span>
  );
}

/** Relative time ("3m ago"), the absolute ISO form on hover (DESIGN §7). v2.1: sans with tabular
 *  figures — it is prose-like, not a machine identifier. */
export function RelativeTime({ value, className }: { value: string | null; className?: string }) {
  if (!value) return <span className="text-muted">—</span>;
  return (
    <time dateTime={value} title={isoLocal(value)} className={cn("tabular-nums", className)}>
      {relative(value)}
    </time>
  );
}

/* ---------- Page structure (v2.1) ---------- */

/** A neutral property tag (tier, "protected", a label) — quiet grey pill, never a state colour. */
export function Pill({
  children,
  className,
  title,
}: {
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 rounded-badge bg-raised px-2 text-[13px] leading-none whitespace-nowrap text-muted",
        className,
      )}
    >
      {children}
    </span>
  );
}

/** Page header: one title, an optional muted meta line under it, the page's actions on the right. */
export function PageHeader({
  title,
  meta,
  actions,
  className,
}: {
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn("flex flex-wrap items-start justify-between gap-x-6 gap-y-3", className)}>
      <div className="flex min-w-0 flex-col gap-1.5">
        <h1 className="text-title font-semibold break-words">{title}</h1>
        {meta && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[14px] text-muted">{meta}</div>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

/** A titled block of a page: heading, an optional one-paragraph description, then the content. */
export function Section({
  title,
  description,
  actions,
  children,
  className,
  headingLevel = 2,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  headingLevel?: 2 | 3;
}) {
  const H = headingLevel === 2 ? "h2" : "h3";
  return (
    <section className={cn("flex flex-col gap-3", className)}>
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <H className="text-section font-semibold">{title}</H>
          {description && <p className="max-w-[72ch] text-[14px] text-muted">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}
