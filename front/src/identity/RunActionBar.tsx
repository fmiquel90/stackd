import { useEffect, useId, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Environment, Run } from "@/api/types";
import type { RunRights } from "@/lib/permissions";
import { formatCounts, outcomeOf, planCounts } from "@/lib/runOutcome";
import { relative } from "@/lib/time";
import { Button } from "@/ui/Button";
import { Dialog, DialogTrigger, Popover, PopoverContent, PopoverTrigger, SheetContent } from "@/ui/overlays";
import { Banner } from "@/ui/primitives";
import { MOBILE, useMediaQuery } from "@/ui/useMediaQuery";
import { cn } from "@/ui/cn";
import { ModifierChips, RunStateBadge } from "./StateBadge";
import { TypeToConfirm, type CascadeItem } from "./TypeToConfirm";

// The decision bar (DESIGN §5.2). It says what the run waits for or how it ended, who triggered and
// confirmed it, where the viewer stands, what the apply can trigger downstream — and every action
// that applies to the state, with the reason in visible text when the viewer cannot take it.

export interface RunActionBarProps {
  run: Run;
  env: Environment;
  rights: RunRights;
  /** Display names resolved from user ids (GET /users/mentionable). */
  triggerer?: string | null;
  confirmer?: string | null;
  me: { email: string; role: string; allowed_tiers: string[] };
  /** "an approver with tier prod other than bob@…" (permissions.whoMayConfirm). */
  whoMayConfirm: string | null;
  cascade: CascadeItem[];
  destroyed: string[];
  replaced: string[];
  /** Permissions may differ per space and are not readable client-side (AUDIT A2). */
  instanceCaveat?: boolean;
  pending?: Partial<Record<"confirm" | "discard" | "cancel" | "replan", boolean>>;
  /** The API's own refusal, shown verbatim. */
  apiError?: string | null;
  onConfirm: () => void;
  onDiscard: () => void;
  onCancel: () => void;
  onReplan: () => void;
  /** Next/previous run that needs the viewer (DESIGN §5.2 next decision). */
  prevDecision?: string | null;
  nextDecision?: string | null;
  className?: string;
}

const RUNNING_WORDS: Partial<Record<Run["state"], string>> = {
  preparing: "Preparing the workspace…",
  planning: "Planning…",
  checking: "Running checks…",
  confirmed: "Apply confirmed — waiting for a worker…",
  applying: "Applying…",
  running: "Running the command…",
};

export function stateSentence(
  run: Run,
  rights: RunRights,
  who: string | null,
  confirmer?: string | null,
): string {
  const outcome = outcomeOf(run);
  const counts = planCounts(run);
  switch (outcome) {
    case "applied":
      return `Applied ${counts ? formatCounts(counts) : ""} ${run.finished_at ? relative(run.finished_at) : ""} — ${
        run.confirmed_by_user_id ? `confirmed by ${confirmer ?? "a user"}` : "confirmed automatically"
      }.`.replace(/\s+/g, " ");
    case "no_changes":
      return "No changes — nothing was applied.";
    case "destroyed":
      return `Destroyed ${counts?.destroy ?? 0} resource(s) — confirmed by ${confirmer ?? "a user"}.`;
    case "planned":
      return "Plan-only run (pull request) — nothing is applied.";
    case "executed":
      return `Command ${run.command?.name ?? ""} executed.`;
    case "failed_during_apply":
      return "Failed during apply — infrastructure may be partially changed.";
    case "failed":
      return "Failed before anything was applied.";
    case "discarded":
      return "Discarded — nothing was applied.";
    case "canceled":
      return "Canceled — nothing was applied.";
  }
  if (run.state === "unconfirmed") {
    if (rights.blockedForAll.length) return `Apply is blocked: ${rights.blockedForAll[0]}.`;
    if (rights.needsYou) return "Waiting for your decision.";
    return `Waiting for a decision — needs ${who ?? "an authorized approver"}.`;
  }
  if (run.state === "queued") return "Queued — waiting for the environment and a worker.";
  if (run.cancel_requested_at && RUNNING_WORDS[run.state] && run.state !== "confirmed")
    return "Stop requested — waiting for the worker to stop the tool…";
  return RUNNING_WORDS[run.state] ?? run.state;
}

function cancelLabel(kind: "cancel" | "stop" | "stop_apply", requested: boolean, armed: boolean): string {
  if (kind === "cancel") return "Cancel run";
  if (requested) return "Stop again";
  if (kind === "stop") return "Stop run";
  return armed ? "Stop the apply? It may be left partly applied — click again" : "Stop apply";
}

function Reason({ id, action, reasons }: { id: string; action: string; reasons: string[] }) {
  return (
    <li id={id}>
      <span className="font-semibold">{action} unavailable:</span> {reasons.join("; ")}.
    </li>
  );
}

export function RunActionBar(props: RunActionBarProps) {
  const {
    run,
    env,
    rights,
    triggerer,
    confirmer,
    me,
    whoMayConfirm,
    cascade,
    pending = {},
    apiError,
  } = props;
  const [open, setOpen] = useState(false);
  // Stopping an apply halfway can leave infrastructure partly changed: a second, explicit click.
  const [stopArmed, setStopArmed] = useState(false);
  useEffect(() => {
    if (!stopArmed) return;
    const t = setTimeout(() => setStopArmed(false), 6000);
    return () => clearTimeout(t);
  }, [stopArmed]);
  const mobile = useMediaQuery(MOBILE);
  const rid = useId();
  const counts = planCounts(run);
  const pendingRun = run.state === "unconfirmed";

  const confirmBtn = (
    <Button
      data-action="confirm"
      aria-keyshortcuts="c"
      variant="decision"
      size={mobile ? "touch" : "md"}
      className={mobile ? "flex-1" : undefined}
      disabled={rights.confirm.reasons.length > 0}
      aria-describedby={rights.confirm.reasons.length ? `${rid}-confirm` : undefined}
      loading={pending.confirm}
      onClick={rights.highRisk ? undefined : props.onConfirm}
    >
      {run.type === "destroy" ? "Confirm destroy" : "Confirm apply"}
    </Button>
  );

  const friction = (
    <TypeToConfirm
      name={env.name}
      verb={run.type === "destroy" ? "destroy" : "apply"}
      because={[...(run.type === "destroy" ? ["destroy run"] : []), ...rights.fourEyes.because]}
      counts={counts}
      destroyed={props.destroyed}
      replaced={props.replaced}
      cascade={cascade}
      pending={pending.confirm}
      onCancel={() => setOpen(false)}
      onConfirm={() => {
        props.onConfirm();
      }}
    />
  );

  let confirmControl: ReactNode = null;
  if (rights.confirm.visible) {
    if (!rights.highRisk || rights.confirm.reasons.length) confirmControl = confirmBtn;
    else if (mobile)
      confirmControl = (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild>{confirmBtn}</DialogTrigger>
          <SheetContent side="bottom" title="Confirm">
            {friction}
          </SheetContent>
        </Dialog>
      );
    else
      confirmControl = (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>{confirmBtn}</PopoverTrigger>
          <PopoverContent
            align="end"
            aria-label={`Confirm ${run.type === "destroy" ? "destroy" : "apply"} on ${env.name}`}
          >
            {friction}
          </PopoverContent>
        </Popover>
      );
  }

  const unavailable = (
    [
      ["Confirm", rights.confirm, "confirm"],
      ["Discard", rights.discard, "discard"],
      [rights.cancelKind === "cancel" ? "Cancel" : "Stop", rights.cancel, "cancel"],
    ] as const
  ).filter(([, r]) => r.visible && r.reasons.length);

  // v2.1: one headline, one quiet line of context, the details on demand. Nothing is removed — the
  // four-eyes rule, your standing and the cascade sit under "Details", and a refused action still
  // states its reason in plain sight below the bar.
  const fourEyesLine =
    rights.fourEyes.required && run.type !== "proposed"
      ? run.confirmed_by_user_id
        ? `Four-eyes · triggered by ${triggerer ?? (rights.fourEyes.triggererId ? "a user" : run.triggered_by)}, confirmed by ${confirmer ?? "a user"}`
        : rights.fourEyes.triggererId
          ? `Four-eyes · ${triggerer ?? "a user"} triggered it, someone else must confirm`
          : `Four-eyes · triggered by ${run.triggered_by}`
      : triggerer || run.confirmed_by_user_id
        ? `Triggered by ${triggerer ?? run.triggered_by}${
            run.confirmed_by_user_id && outcomeOf(run) !== "applied" && outcomeOf(run) !== "destroyed"
              ? ` · confirmed by ${confirmer ?? "a user"}`
              : ""
          }`
        : null;
  const standing = pendingRun
    ? rights.confirm.reasons.length
      ? "you cannot confirm"
      : "you can confirm"
    : null;
  const hasDetails = pendingRun || (rights.fourEyes.required && run.type !== "proposed");

  return (
    <section
      aria-label="Decision"
      className={cn(
        "flex flex-col gap-2 border-b border-line bg-base px-6 py-4",
        pendingRun && rights.needsYou && "border-l-[3px] border-l-st-decision",
        props.className,
      )}
    >
      <div className="flex items-center justify-between gap-x-6 gap-y-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1" aria-live="polite">
            <RunStateBadge
              run={run}
              decision={pendingRun ? (rights.needsYou ? "needsYou" : "waiting") : undefined}
            />
            <ModifierChips modifiers={{ mocked: run.used_mocks, fallback: run.used_secret_fallback }} />
            <span className="text-[16px] font-semibold">
              {stateSentence(run, rights, whoMayConfirm, confirmer)}
            </span>
          </div>
          {(fourEyesLine || standing || cascade.length > 0) && (
            <p className="text-[14px] text-muted">
              {[
                fourEyesLine,
                standing,
                cascade.length > 0
                  ? `can trigger ${cascade.map((c) => c.label).join(", ")}${
                      cascade.every((c) => c.likelihood !== "will_plan") ? " if outputs change" : ""
                    }`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
          {hasDetails && (
            <details className="text-[14px] text-muted">
              <summary className="w-fit select-none hover:text-primary">Details</summary>
              <div className="mt-2 flex flex-col gap-1 border-l border-line pl-3">
                {rights.fourEyes.required && run.type !== "proposed" && (
                  <div>Four-eyes applies: {rights.fourEyes.because.join(", ")}.</div>
                )}
                {pendingRun && (
                  <div>
                    You: {me.email} · {me.role} · tiers {me.allowed_tiers.join(", ") || "none"}.
                    {props.instanceCaveat && " Based on your instance permissions."}
                  </div>
                )}
                {cascade.map((c) => (
                  <div key={c.label}>
                    <span className="font-medium text-primary">{c.label}</span>{" "}
                    {c.likelihood === "will_plan"
                      ? "will plan after this apply"
                      : `plans if ${c.outputs?.join(", ") || "outputs"} change`}
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>

        <div
          className={cn(
            "flex shrink-0 items-center gap-2",
            mobile &&
              "fixed inset-x-0 bottom-0 z-30 border-t border-line bg-raised p-3 pb-[max(12px,env(safe-area-inset-bottom))]",
          )}
        >
          {rights.cancel.visible && (
            <Button
              data-action="cancel"
              aria-keyshortcuts="x"
              variant="ghost"
              size={mobile ? "touch" : "md"}
              disabled={rights.cancel.reasons.length > 0}
              aria-describedby={rights.cancel.reasons.length ? `${rid}-cancel` : undefined}
              loading={pending.cancel}
              onClick={() => {
                if (rights.cancelKind === "stop_apply" && !stopArmed && !run.cancel_requested_at) {
                  setStopArmed(true);
                  return;
                }
                setStopArmed(false);
                props.onCancel();
              }}
            >
              {cancelLabel(rights.cancelKind, !!run.cancel_requested_at, stopArmed)}
            </Button>
          )}
          {rights.discard.visible && (
            <Button
              data-action="discard"
              aria-keyshortcuts="d"
              variant="ghost"
              size={mobile ? "touch" : "md"}
              disabled={rights.discard.reasons.length > 0}
              aria-describedby={rights.discard.reasons.length ? `${rid}-discard` : undefined}
              loading={pending.discard}
              onClick={props.onDiscard}
            >
              Discard
            </Button>
          )}
          {confirmControl}
          {!pendingRun && rights.replan.visible && !mobile && (
            <Button
              variant="secondary"
              disabled={rights.replan.reasons.length > 0}
              loading={pending.replan}
              onClick={props.onReplan}
            >
              Plan again
            </Button>
          )}
          {(props.prevDecision || props.nextDecision) && !mobile && (
            <span className="ml-1 flex items-center border-l border-line pl-2">
              <DecisionLink
                to={props.prevDecision}
                label="Previous run that needs you"
                icon={<ChevronLeft size={16} aria-hidden />}
              />
              <DecisionLink
                to={props.nextDecision}
                label="Next run that needs you"
                icon={<ChevronRight size={16} aria-hidden />}
              />
            </span>
          )}
        </div>
      </div>

      {unavailable.length > 0 && (
        <ul className="text-[13px] text-muted">
          {unavailable.map(([action, r, key]) => (
            <Reason key={key} id={`${rid}-${key}`} action={action} reasons={r.reasons} />
          ))}
        </ul>
      )}

      {apiError && (
        <Banner tone="failed" role="alert" title="The API refused the action">
          {apiError}
        </Banner>
      )}
    </section>
  );
}

function DecisionLink({ to, label, icon }: { to?: string | null; label: string; icon: ReactNode }) {
  if (!to)
    return (
      <span aria-hidden className="p-1 text-muted">
        {icon}
      </span>
    );
  return (
    <Link to={to} aria-label={label} title={label} className="rounded-base p-1 hover:bg-surface">
      {icon}
    </Link>
  );
}
