import type { ReactNode } from "react";

/**
 * A form field's help line, replaced by its error when there is one (a client-side check, or the
 * API's 422 for that field). The error carries a glyph and words, never colour alone.
 */
export function FieldHelp({ error, help }: { error?: string | null; help?: ReactNode }) {
  if (error)
    return (
      <span className="text-st-failed" role="alert">
        <span aria-hidden>✕ </span>
        {error}
      </span>
    );
  return help ? <>{help}</> : null;
}
