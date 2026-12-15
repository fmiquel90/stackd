import { memo, type ReactNode } from "react";
import Anser from "anser";

// ANSI rendering with anser, mapped onto the tokens (DESIGN §5.3): red → failed, green → finished,
// yellow → bold primary (never amber: amber means a human decision), blue → running, magenta → mock.

const FG: Record<string, string> = {
  "ansi-black": "text-muted",
  "ansi-red": "text-st-failed",
  "ansi-green": "text-st-finished",
  "ansi-yellow": "text-primary font-semibold",
  "ansi-blue": "text-st-running",
  "ansi-magenta": "text-mocked",
  "ansi-cyan": "text-primary",
  "ansi-white": "text-primary",
  "ansi-bright-black": "text-muted",
  "ansi-bright-red": "text-st-failed",
  "ansi-bright-green": "text-st-finished",
  "ansi-bright-yellow": "text-primary font-semibold",
  "ansi-bright-blue": "text-st-running",
  "ansi-bright-magenta": "text-mocked",
  "ansi-bright-cyan": "text-primary",
  "ansi-bright-white": "text-primary",
};

/** Strip every escape sequence: for search and copy. */
export function stripAnsi(text: string): string {
  return Anser.ansiToText(text).replace(/\r/g, "");
}

/** `text` with each case-insensitive occurrence of `query` wrapped in a <mark> (search hits). */
function marked(text: string, query: string | undefined): ReactNode {
  if (!query) return text;
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const out: ReactNode[] = [];
  let from = 0;
  let at = lower.indexOf(q);
  while (at >= 0) {
    if (at > from) out.push(text.slice(from, at));
    out.push(
      <mark key={at} className="rounded-[1px] bg-raised text-primary outline outline-1 outline-ring">
        {text.slice(at, at + q.length)}
      </mark>,
    );
    from = at + q.length;
    at = lower.indexOf(q, from);
  }
  if (!out.length) return text;
  if (from < text.length) out.push(text.slice(from));
  return out;
}

export const AnsiText = memo(function AnsiText({ text, query }: { text: string; query?: string }) {
  if (!text.includes(String.fromCharCode(27))) return <>{marked(text.replace(/\r/g, ""), query)}</>;
  const parts = Anser.ansiToJson(text, { use_classes: true, remove_empty: true });
  return (
    <>
      {parts.map((p, i) => {
        const cls = [p.fg ? FG[p.fg] : "", p.decorations?.includes("bold") ? "font-semibold" : ""]
          .filter(Boolean)
          .join(" ");
        const content = marked(p.content.replace(/\r/g, ""), query);
        return cls ? (
          <span key={i} className={cls}>
            {content}
          </span>
        ) : (
          <span key={i}>{content}</span>
        );
      })}
    </>
  );
});
