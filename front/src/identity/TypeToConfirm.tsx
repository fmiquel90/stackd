import { useId, useState, type FormEvent, type ReactNode } from "react";
import type { PlanCounts } from "@/lib/runOutcome";
import { Button } from "@/ui/Button";
import { shortId } from "@/lib/ids";
import { ProblemBanner } from "@/ui/ProblemBanner";
import { Banner, Input } from "@/ui/primitives";
import { PlanCountsBig } from "./PlanDiff";

// The typed-name friction (DESIGN §5.2, §5.7): a misclick safeguard, not a permission check — the API
// still evaluates can_apply. Destroyed and replaced addresses are listed in full, never truncated.
// The text to type is `stack/env` (`demo-network/prod`): every stack has a `prod`, and typing the
// env name alone proves nothing about which one is applied.

export interface CascadeItem {
  label: string;
  envId?: string;
  likelihood: "will_plan" | "plans_if_outputs_change";
  outputs?: string[];
  mock?: boolean;
  /** The downstream env holds an unconfirmed plan: the plan this apply triggers waits behind it. */
  heldBy?: { runId: string; mocked: boolean };
}

export interface TypeToConfirmProps {
  /** The name to type: `stack/env` (the env name alone when the stack is unknown). */
  name: string;
  /** "apply" or "destroy" — the submit says exactly what happens. */
  verb: "apply" | "destroy";
  /** Why the friction applies ("four-eyes tier prod", "destroy run"). */
  because: string[];
  counts: PlanCounts | null;
  destroyed: string[];
  replaced: string[];
  cascade: CascadeItem[];
  pending?: boolean;
  /** The plan could not be loaded: the confirmer cannot see the resource list. */
  planUnavailable?: boolean;
  /** The plan's commit is behind the branch head ("Applies c9ce7f8 — the branch is now at b9022e3"). */
  staleNote?: ReactNode;
  /** The API's refusal of the confirm: shown here, not behind the popover. */
  error?: unknown;
  onConfirm: () => void;
  onCancel: () => void;
}

export function TypeToConfirm({
  name,
  verb,
  because,
  counts,
  destroyed,
  replaced,
  cascade,
  pending,
  planUnavailable,
  staleNote,
  error,
  onConfirm,
  onCancel,
}: TypeToConfirmProps) {
  const [typed, setTyped] = useState("");
  const inputId = useId();
  const ok = typed === name;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ok && !pending) onConfirm();
  };
  return (
    <form onSubmit={submit} className="flex w-[min(440px,calc(100vw-48px))] flex-col gap-4">
      <div className="flex flex-col gap-0.5">
        <div className="text-section font-semibold">
          Confirm {verb} on <span className="font-data">{name}</span>
        </div>
        <div className="text-[14px] text-muted">Required because: {because.join(" · ")}</div>
      </div>
      {counts && <PlanCountsBig counts={counts} />}
      {planUnavailable && (
        <Banner tone="failed" title="The plan could not be displayed">
          You are confirming without seeing the resource list. Retry loading the plan first if you can.
        </Banner>
      )}
      {staleNote && (
        <Banner tone="decision" title="Stale plan">
          {staleNote}
        </Banner>
      )}
      {(destroyed.length > 0 || replaced.length > 0) && (
        <div
          tabIndex={0}
          role="region"
          aria-label="Resources destroyed or replaced"
          className="max-h-48 overflow-auto rounded-base border border-st-failed bg-tint-failed px-3 py-2"
        >
          {destroyed.length > 0 && (
            <>
              <div className="eyebrow mb-0.5 text-st-failed">− Destroyed · {destroyed.length}</div>
              <ul className="mb-1 font-data text-[13px]">
                {destroyed.map((a) => (
                  <li key={a} className="break-all">
                    {a}
                  </li>
                ))}
              </ul>
            </>
          )}
          {replaced.length > 0 && (
            <>
              <div className="eyebrow mb-0.5 text-st-failed">± Replaced · {replaced.length}</div>
              <ul className="font-data text-[13px]">
                {replaced.map((a) => (
                  <li key={a} className="break-all">
                    {a}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {cascade.length > 0 && (
        <div className="text-[14px]">
          <div className="eyebrow mb-1 text-muted">This {verb} can trigger</div>
          <ul className="flex flex-col gap-0.5">
            {cascade.map((c) => (
              <li key={c.label}>
                <span className="font-medium">{c.label}</span>{" "}
                <span className="text-muted">
                  {c.likelihood === "will_plan"
                    ? "— will plan"
                    : `— plans if ${c.outputs?.join(", ") || "outputs"} change`}
                </span>
                {c.mock && <span className="text-mocked"> · ◆ mock defined</span>}
                {c.heldBy && (
                  <div className={c.heldBy.mocked ? "text-mocked" : "text-muted"}>
                    {c.heldBy.mocked ? "◆ " : ""}holds an unconfirmed {c.heldBy.mocked ? "mocked " : ""}plan
                    (run <span className="font-data">{shortId(c.heldBy.runId)}</span>): the new plan waits
                    until it is discarded or confirmed.
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <label htmlFor={inputId} className="flex flex-col gap-1.5">
        <span className="text-[14px] text-muted">
          Type <span className="font-data font-semibold text-primary">{name}</span> to confirm
        </span>
        <Input
          id={inputId}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          autoFocus
        />
      </label>
      {error != null && <ProblemBanner error={error} title={`The API refused the ${verb}`} />}
      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant={verb === "destroy" ? "danger" : "decision"}
          disabled={!ok}
          loading={pending}
        >
          Confirm {verb} on {name}
        </Button>
      </div>
    </form>
  );
}
