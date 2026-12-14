import type { ReactNode } from "react";
import { RotateCw } from "lucide-react";
import { ApiError, type ProblemFieldError } from "@/api/client";
import { Button } from "./Button";
import { Banner } from "./primitives";

// An API refusal (RFC 9457 problem+json) in words: its detail, and for a 422 the list of fields at
// fault — where, and what is wrong. Never the offending input (it may be a secret).

/** Where a 422 field error points, in the payload's terms ("stacks › 0 › environments › 1 › tier"). */
export function formatLoc(loc: ProblemFieldError["loc"]): string {
  const parts = loc[0] === "body" || loc[0] === "query" ? loc.slice(1) : loc;
  return parts.length ? parts.join(" › ") : "request";
}

/** True when the request never got an answer (offline, DNS, server down behind the proxy). */
export function isNetworkError(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof Error && /failed to fetch|networkerror|load failed/i.test(error.message))
  );
}

/** One sentence a person can act on, for any error a query or a mutation can throw. */
export function problemText(error: unknown): string {
  if (error instanceof ApiError) {
    const detail = error.detail && error.detail !== error.title ? error.detail : undefined;
    if (error.status === 401) return "Your session has expired. Sign in again to continue.";
    if (error.status === 403) return detail ?? "You are not allowed to do this.";
    if (error.status === 404) return detail ?? "It no longer exists, or you cannot see it.";
    if (error.status === 409) return detail ?? "Something changed in the meantime. Reload and try again.";
    if (error.status === 422)
      return detail && !/payload failed validation/i.test(detail) ? detail : "Some fields are not valid.";
    if (error.status === 429) return detail ?? "Too many requests. Wait a moment, then try again.";
    if (error.status >= 500)
      return detail ?? `Stackd failed to answer (${error.status}). Try again in a moment.`;
    return detail ?? error.title;
  }
  if (isNetworkError(error)) return "Stackd cannot be reached. Check your connection, then try again.";
  if (error instanceof Error) return error.message;
  return String(error);
}

/** The 422 message for one form field, matched on the last segment of its location. */
export function fieldError(error: unknown, field: string): string | undefined {
  if (!(error instanceof ApiError) || !error.errors) return undefined;
  return error.errors.find((e) => String(e.loc[e.loc.length - 1]) === field)?.msg;
}

export function ProblemBanner({ error, title }: { error: unknown; title?: string }) {
  const api = error instanceof ApiError ? error : null;
  const heading =
    title ?? (api?.status === 403 ? "Not allowed" : api?.status === 422 ? "Not saved" : "That did not work");
  return (
    <Banner tone="failed" role="alert" title={heading}>
      <span>{problemText(error)}</span>
      {api?.errors && api.errors.length > 0 && (
        <ul className="mt-1 flex flex-col gap-0.5 text-[13px]">
          {api.errors.map((e, i) => (
            <li key={i}>
              <span className="font-data text-muted">{formatLoc(e.loc)}</span> — {e.msg}
            </li>
          ))}
        </ul>
      )}
    </Banner>
  );
}

/**
 * A query that failed: say so, with a way forward. Never render an empty state ("no stack yet",
 * "never run") in place of this — an error is not an absence.
 */
export function QueryError({
  error,
  title = "This could not be loaded",
  onRetry,
  children,
}: {
  error: unknown;
  title?: ReactNode;
  onRetry?: () => void;
  children?: ReactNode;
}) {
  return (
    <Banner
      tone="failed"
      role="alert"
      title={title}
      action={
        onRetry && (
          <Button
            size="sm"
            variant="secondary"
            onClick={onRetry}
            icon={<RotateCw size={13} strokeWidth={1.75} aria-hidden />}
          >
            Retry
          </Button>
        )
      }
    >
      {problemText(error)}
      {children}
    </Banner>
  );
}
