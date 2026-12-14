import { Link } from "react-router-dom";
import type { CheckResult, Run } from "@/api/types";
import { checkEntries, ranAfterPlanHooks } from "@/lib/phases";
import { Badge, Table, Td, Th, type Tone } from "@/ui/primitives";

export { checkEntries, ranAfterPlanHooks };

// The run page's Checks tab (DESIGN §5.2): one row per hook check, from every stage of the plan and
// apply jobs (`check_results.results`, SPECS §8.3); older runs fall back to their warn/fail `checks`.
// A check's own output (the tail of the hook's output, when the API records it) is what explains a
// failure — `exit 1` alone does not.

const STATUS: Record<string, { tone: Tone; glyph: string; label: string }> = {
  ok: { tone: "finished", glyph: "✓", label: "Passed" },
  warn: { tone: "decision", glyph: "!", label: "Warning" },
  fail: { tone: "failed", glyph: "✕", label: "Failed" },
};
const UNKNOWN = { tone: "queued" as Tone, glyph: "?", label: "" };

// The apply job's stages: a warning there comes after the confirmation and only informs.
const APPLY_STAGES = new Set(["before_apply", "after_apply"]);

function warnNote(stage: string | undefined): { text: string; decision: boolean } | null {
  if (!stage) return null; // older run: the stage, hence the meaning of the warning, is unknown
  return APPLY_STAGES.has(stage)
    ? { text: "after confirmation — informational", decision: false }
    : { text: "manual confirmation required", decision: true };
}

/** Settings pages whose Hooks section defines platform hooks: the stack's and the environment's. */
export interface HookSettingsLinks {
  stack?: { href: string; label: string } | null;
  env?: { href: string; label: string } | null;
}

/** The hook's output, bounded and scrollable (mono, as printed). */
export function CheckOutput({ check }: { check: Pick<CheckResult, "output" | "detail"> }) {
  if (!check.output)
    return check.detail ? <span className="font-data text-[13px]">{check.detail}</span> : null;
  return (
    <pre
      tabIndex={0}
      role="region"
      aria-label="Hook output"
      className="max-h-48 overflow-auto rounded-base bg-sunken px-2.5 py-1.5 font-data text-[13px] leading-[18px] whitespace-pre-wrap text-primary [overflow-wrap:anywhere]"
    >
      {check.output}
    </pre>
  );
}

/** "Defined in: demo-app/staging settings" (platform hook), or the repo's `.stackd.yml`. */
export function DefinedIn({ check, links }: { check: CheckResult; links?: HookSettingsLinks }) {
  const scope = check.hook_scope;
  const target =
    scope === "stack" ? links?.stack : scope === "environment" || scope === "env" ? links?.env : null;
  if (target)
    return (
      <span className="text-[13px] text-muted">
        Defined in:{" "}
        <Link to={target.href} className="link">
          {target.label} settings
        </Link>
      </span>
    );
  if (check.source === "repo")
    return (
      <span className="text-[13px] text-muted">
        Defined in: the repository&apos;s <span className="font-data">.stackd.yml</span>
      </span>
    );
  return null;
}

export function CheckList({
  checkResults,
  hookLinks,
}: {
  checkResults: Run["check_results"];
  hookLinks?: HookSettingsLinks;
}) {
  const entries = checkEntries(checkResults);
  if (entries.length === 0) return null;
  return (
    <Table>
      <thead>
        <tr>
          <Th>Status</Th>
          <Th>Stage</Th>
          <Th>Check</Th>
          <Th>Output</Th>
        </tr>
      </thead>
      <tbody>
        {entries.map((c, i) => {
          const s = STATUS[c.status] ?? UNKNOWN;
          const note = c.status === "warn" ? warnNote(c.stage) : null;
          return (
            // One hook can report at several stages: the key carries the stage and the position.
            <tr key={`${c.stage ?? "-"}:${c.name}:${i}`} className="align-baseline">
              <Td>
                <Badge tone={s.tone} glyph={s.glyph}>
                  {s.label || c.status}
                </Badge>
              </Td>
              <Td className="font-data text-[13px] text-muted">
                {c.stage ?? (
                  <span title="Stage not recorded: this run predates per-stage check results">—</span>
                )}
              </Td>
              <Td className="font-medium">
                <div className="flex flex-col gap-0.5">
                  <span>{c.name}</span>
                  <DefinedIn check={c} links={hookLinks} />
                </div>
              </Td>
              <Td className="max-w-[640px] text-[13px] text-muted">
                <div className="flex flex-col gap-1">
                  {c.output ? (
                    <>
                      <CheckOutput check={c} />
                      {c.detail && <span className="font-data">{c.detail}</span>}
                    </>
                  ) : (
                    c.detail && <span className="font-data whitespace-pre-wrap">{c.detail}</span>
                  )}
                  {note && (
                    <span className={note.decision ? "text-st-decision" : "text-muted"}>{note.text}</span>
                  )}
                </div>
              </Td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}
