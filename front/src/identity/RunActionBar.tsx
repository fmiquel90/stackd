import { Fragment, useEffect, useId, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Environment, Run } from "@/api/types";
import type { DocTopic } from "@/lib/docs";
import type { RunRights } from "@/lib/permissions";
import { formatCounts, isTerminal, outcomeOf, planCounts } from "@/lib/runOutcome";
import { relative } from "@/lib/time";
import { Button } from "@/ui/Button";
import { ConfirmPopover } from "@/ui/ConfirmPopover";
import { Dialog, DialogTrigger, Popover, PopoverContent, PopoverTrigger, SheetContent } from "@/ui/overlays";
import { HelpLink } from "@/ui/primitives";
import { ProblemBanner } from "@/ui/ProblemBanner";
import { MOBILE, useMediaQuery } from "@/ui/useMediaQuery";
import { cn } from "@/ui/cn";
import { ModifierChips, RunStateBadge } from "./StateBadge";
import { TypeToConfirm, type CascadeItem } from "./TypeToConfirm";

// The decision bar (DESIGN §5.2). It says what the run waits for or how it ended, who triggered and
// confirmed it, where the viewer stands, what the apply can trigger downstream — and every action
// that applies to the state, with the reason in visible text when the viewer cannot take it.

export type RunAction = "confirm" | "discard" | "cancel" | "replan";

export interface RunActionBarProps {
  run: Run;
  env: Environment;
  /** The stack's name: the typed confirmation is `stack/env`. */
  stackName?: string;
  rights: RunRights;
  /** Display names resolved from user ids (GET /users/mentionable). */
  triggerer?: string | null;
  confirmer?: string | null;
  /** Who discarded or canceled the run (`ended_by_user_id`). */
  endedBy?: string | null;
  /** How the run came to be, when not a person: "caused by your apply of demo-network/prod". */
  origin?: ReactNode;
  me: { id?: string; email: string; role: string; allowed_tiers: string[] };
  /** "an approver with tier prod other than bob@…" (permissions.whoMayConfirm). */
  whoMayConfirm: string | null;
  cascade: CascadeItem[];
  /** Terminal runs: the downstream runs this one triggered (links), instead of the cascade forecast. */
  triggered?: { id: string; label: string; href: string }[];
  destroyed: string[];
  replaced: string[];
  /** Permissions may differ per space and are not readable client-side (AUDIT A2). */
  instanceCaveat?: boolean;
  /** A queued run: what holds it (drives the headline). */
  queuedFor?: "environment" | "worker" | null;
  /** The plan could not be loaded: Confirm goes through the typed friction, which says so. */
  planUnavailable?: boolean;
  /** The plan's commit is behind the branch head — repeated in the confirm friction. */
  staleNote?: ReactNode;
  /** What "Plan again" plans, said next to it ("the same commit c9ce7f8"). */
  replanHint?: string | null;
  pending?: Partial<Record<RunAction, boolean>>;
  /** The API's refusal of the last action, and which action it was. */
  error?: unknown;
  errorAction?: RunAction | null;
  onConfirm: () => void;
  onDiscard: () => void;
  onCancel: () => void;
  onReplan: () => void;
  /** Viewer who cannot confirm: ask someone who can (opens the discussion, prefilled). */
  onAskReview?: () => void;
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

export interface SentenceContext {
  endedBy?: string | null;
  queuedFor?: "environment" | "worker" | null;
  env?: Pick<Environment, "allow_mock_apply" | "allow_fallback_apply">;
}

export function stateSentence(
  run: Run,
  rights: RunRights,
  who: string | null,
  confirmer?: string | null,
  ctx: SentenceContext = {},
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
      return ctx.endedBy
        ? `Discarded by ${ctx.endedBy} — nothing was applied.`
        : "Discarded — nothing was applied.";
    case "canceled":
      return ctx.endedBy
        ? `Canceled by ${ctx.endedBy} — nothing was applied.`
        : "Canceled — nothing was applied.";
  }
  if (run.state === "unconfirmed") {
    if (rights.blockedForAll.length) {
      // Said once, in plain words; the mock banner below explains what a placeholder is.
      if (run.used_mocks && !ctx.env?.allow_mock_apply)
        return "Apply is blocked: this plan used placeholder values.";
      if (run.used_secret_fallback && !ctx.env?.allow_fallback_apply)
        return "Apply is blocked: a secret came from a fallback, not the real source.";
      return `Apply is blocked: ${rights.blockedForAll[0]}.`;
    }
    if (rights.needsYou) return "Waiting for your decision.";
    return `Waiting for a decision — needs ${who ?? "an authorized approver"}.`;
  }
  if (run.state === "queued") {
    if (ctx.queuedFor === "environment") return "Queued — waiting for the environment.";
    if (ctx.queuedFor === "worker") return "Queued — waiting for a worker.";
    return "Queued — waiting for the environment and a worker.";
  }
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

/**
 * Discard and Cancel ask first (a confirm popover, not a typed name) when the environment is
 * protected, its tier requires four-eyes (fail-closed: a tier missing from the catalog counts), or
 * the viewer did not trigger the run. Otherwise one click.
 */
export function endFriction(
  run: Pick<Run, "trigger_user_id">,
  env: Pick<Environment, "protected">,
  rights: Pick<RunRights, "fourEyes">,
  meId: string | undefined,
): boolean {
  const tierFourEyes = rights.fourEyes.because.some((b) => b.startsWith("tier "));
  return env.protected || tierFourEyes || !meId || run.trigger_user_id !== meId;
}

/** The docked phone bar has at least one button (no empty strip on a finished run). */
export function hasDockedActions(rights: RunRights): boolean {
  return rights.cancel.visible || rights.discard.visible || rights.confirm.visible;
}

/** Confirm reasons in words, without what the headline already says (the mock / fallback gates). */
function confirmReasons(rights: RunRights): string[] {
  return rights.confirm.reasons
    .filter((r) => !rights.blockedForAll.includes(r))
    .map((r) =>
      r.startsWith("you triggered this run") ? "you triggered this run (four-eyes needs someone else)" : r,
    );
}

/** The help link under a disabled action names what it explains (DESIGN §7, Help). */
const HELP_TEXT: Partial<Record<DocTopic, string>> = {
  canApply: "Who may confirm an apply",
  fourEyes: "How four-eyes works",
};

function Reason({
  id,
  action,
  reasons,
  help,
}: {
  id: string;
  action: string;
  reasons: string[];
  help?: DocTopic;
}) {
  return (
    <li id={id}>
      <span className="font-semibold">{action} unavailable:</span> {reasons.join(" · ")}.
      {help && HELP_TEXT[help] && (
        <>
          {" "}
          <HelpLink topic={help}>{HELP_TEXT[help]}</HelpLink>
        </>
      )}
    </li>
  );
}

const DISABLED_LOOK =
  "aria-disabled:cursor-not-allowed aria-disabled:border-dashed aria-disabled:border-control aria-disabled:bg-raised aria-disabled:text-muted aria-disabled:hover:bg-raised";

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
    error,
    errorAction,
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
  const terminal = isTerminal(run.state);
  const target = props.stackName ? `${props.stackName}/${env.name}` : env.name;
  const verb = run.type === "destroy" ? "destroy" : "apply";
  // Confirming a plan nobody could display goes through the typed friction, which says so.
  const friction = rights.highRisk || !!props.planUnavailable;
  const confirmBlocked = rights.confirm.reasons.length > 0;
  // The gates that block everyone are said by the headline, the viewer's own refusals by the list.
  const confirmDescribedBy = [
    rights.blockedForAll.length > 0 && `${rid}-headline`,
    confirmReasons(rights).length > 0 && `${rid}-confirm`,
  ]
    .filter(Boolean)
    .join(" ");
  const askFirst = endFriction(run, env, rights, me.id);

  const confirmBtn = (
    <Button
      data-action="confirm"
      aria-keyshortcuts="c"
      variant="decision"
      size={mobile ? "touch" : "md"}
      className={cn(mobile && "flex-1", DISABLED_LOOK)}
      // aria-disabled, not disabled: the button stays focusable and its reason is read with it.
      aria-disabled={confirmBlocked || undefined}
      aria-describedby={confirmBlocked ? confirmDescribedBy : undefined}
      loading={pending.confirm}
      onClick={confirmBlocked || friction ? undefined : props.onConfirm}
    >
      {run.type === "destroy" ? "Confirm destroy" : "Confirm apply"}
    </Button>
  );

  const frictionForm = (
    <TypeToConfirm
      name={target}
      verb={verb}
      because={[
        ...(run.type === "destroy" ? ["destroy run"] : []),
        ...rights.fourEyes.because,
        ...(props.planUnavailable ? ["the plan could not be displayed"] : []),
      ]}
      counts={counts}
      destroyed={props.destroyed}
      replaced={props.replaced}
      cascade={cascade}
      pending={pending.confirm}
      planUnavailable={props.planUnavailable}
      staleNote={props.staleNote}
      error={errorAction === "confirm" ? error : undefined}
      onCancel={() => setOpen(false)}
      onConfirm={() => {
        props.onConfirm();
      }}
    />
  );

  let confirmControl: ReactNode = null;
  if (rights.confirm.visible) {
    if (!friction || confirmBlocked) confirmControl = confirmBtn;
    else if (mobile)
      confirmControl = (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild>{confirmBtn}</DialogTrigger>
          <SheetContent side="bottom" title="Confirm">
            {frictionForm}
          </SheetContent>
        </Dialog>
      );
    else
      confirmControl = (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>{confirmBtn}</PopoverTrigger>
          <PopoverContent align="end" aria-label={`Confirm ${verb} on ${target}`}>
            {frictionForm}
          </PopoverContent>
        </Popover>
      );
  }

  const byWhom =
    run.trigger_user_id && run.trigger_user_id !== me.id && triggerer
      ? ` It was triggered by ${triggerer}.`
      : "";
  const endQuestion = (what: "discard" | "cancel" | "stop") =>
    what === "discard" ? (
      <>
        Discard this plan on <span className="font-medium">{target}</span>?{byWhom} Nothing is applied and the
        environment is released.
      </>
    ) : what === "cancel" ? (
      <>
        Cancel this run on <span className="font-medium">{target}</span>?{byWhom} Nothing is applied.
      </>
    ) : (
      <>
        Stop this run on <span className="font-medium">{target}</span>?{byWhom} The worker interrupts the tool
        as a Ctrl-C would.
      </>
    );

  const cancelBtn = rights.cancel.visible && (
    <Button
      data-action="cancel"
      aria-keyshortcuts="Shift+X"
      variant="ghost"
      size={mobile ? "touch" : "md"}
      disabled={rights.cancel.reasons.length > 0}
      aria-describedby={rights.cancel.reasons.length ? `${rid}-cancel` : undefined}
      loading={pending.cancel}
      onClick={
        askFirst && rights.cancelKind !== "stop_apply"
          ? undefined
          : () => {
              if (rights.cancelKind === "stop_apply" && !stopArmed && !run.cancel_requested_at) {
                setStopArmed(true);
                return;
              }
              setStopArmed(false);
              props.onCancel();
            }
      }
    >
      {cancelLabel(rights.cancelKind, !!run.cancel_requested_at, stopArmed)}
    </Button>
  );
  const cancelControl =
    cancelBtn &&
    (askFirst && rights.cancelKind !== "stop_apply" && rights.cancel.reasons.length === 0 ? (
      <ConfirmPopover
        trigger={cancelBtn}
        question={endQuestion(rights.cancelKind === "stop" ? "stop" : "cancel")}
        confirmLabel={rights.cancelKind === "stop" ? "Stop run" : "Cancel run"}
        cancelLabel="Keep it"
        onConfirm={props.onCancel}
      />
    ) : (
      cancelBtn
    ));

  const discardBtn = rights.discard.visible && (
    <Button
      data-action="discard"
      aria-keyshortcuts="Shift+D"
      variant="ghost"
      size={mobile ? "touch" : "md"}
      disabled={rights.discard.reasons.length > 0}
      aria-describedby={rights.discard.reasons.length ? `${rid}-discard` : undefined}
      loading={pending.discard}
      onClick={askFirst ? undefined : props.onDiscard}
    >
      Discard
    </Button>
  );
  const discardControl =
    discardBtn &&
    (askFirst && rights.discard.reasons.length === 0 ? (
      <ConfirmPopover
        trigger={discardBtn}
        question={endQuestion("discard")}
        confirmLabel="Discard plan"
        cancelLabel="Keep it"
        onConfirm={props.onDiscard}
      />
    ) : (
      discardBtn
    ));

  const unavailable = (
    [
      ["Confirm", { ...rights.confirm, reasons: confirmReasons(rights) }, "confirm"],
      ["Discard", rights.discard, "discard"],
      [rights.cancelKind === "cancel" ? "Cancel" : "Stop", rights.cancel, "cancel"],
    ] as const
  ).filter(([, r]) => r.visible && r.reasons.length);

  // v2.1: one headline, one quiet line of context, the details on demand. Nothing is removed — the
  // four-eyes rule, your standing and the cascade sit under "Details", and a refused action still
  // states its reason in plain sight below the bar. Decision copy ("someone else must confirm") is
  // for a pending run only: a finished run states what happened.
  const triggeredBy =
    props.origin ?? triggerer ?? (run.triggered_by === "manual" ? "a user" : run.triggered_by);
  const iTriggered = !!me.id && run.trigger_user_id === me.id;
  const fourEyesLine: ReactNode =
    rights.fourEyes.required && run.type !== "proposed" ? (
      run.confirmed_by_user_id ? (
        <>
          Four-eyes · triggered by {triggeredBy}, confirmed by {confirmer ?? "a user"}
        </>
      ) : pendingRun && rights.fourEyes.triggererId && !iTriggered ? (
        <>Four-eyes · {triggerer ?? "a user"} triggered it, someone else must confirm</>
      ) : (
        <>Four-eyes · triggered by {triggeredBy}</>
      )
    ) : triggerer || props.origin || run.confirmed_by_user_id ? (
      <>
        Triggered by {triggeredBy}
        {run.confirmed_by_user_id && outcomeOf(run) !== "applied" && outcomeOf(run) !== "destroyed"
          ? ` · confirmed by ${confirmer ?? "a user"}`
          : ""}
      </>
    ) : null;
  // "you can confirm" only: when you cannot, the reasons below say why — not a second time here.
  const standing = pendingRun && !confirmBlocked ? "you can confirm" : null;
  const triggered = props.triggered ?? [];
  const downstream: ReactNode = terminal ? (
    triggered.length > 0 ? (
      <>
        triggered{" "}
        {triggered.map((t, i) => (
          <Fragment key={t.id}>
            {i > 0 && ", "}
            <Link to={t.href} className="link">
              {t.label}
            </Link>
          </Fragment>
        ))}
      </>
    ) : null
  ) : cascade.length > 0 ? (
    `can trigger ${cascade.map((c) => c.label).join(", ")}${
      cascade.every((c) => c.likelihood !== "will_plan") ? " if outputs change" : ""
    }`
  ) : null;
  const context = [fourEyesLine, standing, downstream].filter(Boolean);
  const hasDetails = pendingRun || (rights.fourEyes.required && run.type !== "proposed");
  const canAsk = pendingRun && confirmBlocked && rights.blockedForAll.length === 0 && !!props.onAskReview;

  const actions = (
    <>
      {cancelControl}
      {discardControl}
      {confirmControl}
    </>
  );
  const hasActions = hasDockedActions(rights);
  const replanHintId = `${rid}-replan`;
  const planAgain = !pendingRun && rights.replan.visible && (
    <Button
      variant="secondary"
      className={mobile ? "self-start" : undefined}
      disabled={rights.replan.reasons.length > 0}
      loading={pending.replan}
      aria-describedby={terminal && props.replanHint ? replanHintId : undefined}
      onClick={props.onReplan}
    >
      Plan again
    </Button>
  );

  return (
    <section
      aria-label="Decision"
      className={cn(
        "flex flex-col gap-2 border-b border-line bg-base px-6 py-4 max-md:px-4",
        pendingRun && rights.needsYou && "border-l-[3px] border-l-st-decision",
        props.className,
      )}
    >
      <div className="flex items-center justify-between gap-x-6 gap-y-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          {/* No live region here: state changes are announced once by the page (useAnnounce), and
              this line carries a relative time that would be re-read every minute. */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <RunStateBadge
              run={run}
              decision={pendingRun ? (rights.needsYou ? "needsYou" : "waiting") : undefined}
            />
            <ModifierChips modifiers={{ mocked: run.used_mocks, fallback: run.used_secret_fallback }} />
            <span id={`${rid}-headline`} className="text-[16px] font-semibold">
              {stateSentence(run, rights, whoMayConfirm, confirmer, {
                endedBy: props.endedBy,
                queuedFor: props.queuedFor,
                env,
              })}
            </span>
          </div>
          {context.length > 0 && (
            <p className="text-[14px] text-muted">
              {context.map((c, i) => (
                <Fragment key={i}>
                  {i > 0 && " · "}
                  {c}
                </Fragment>
              ))}
            </p>
          )}
          {terminal && rights.replan.visible && props.replanHint && (
            <p id={replanHintId} className="text-[13px] text-muted">
              {props.replanHint}
            </p>
          )}
          {/* Phone: "Plan again" stays in the page flow — the dock is for decisions only. */}
          {mobile && planAgain}
          {hasDetails && (
            <details className="text-[14px] text-muted">
              <summary className="min-h-6 w-fit py-0.5 select-none hover:text-primary max-md:py-3">
                Details
              </summary>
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
                {!terminal &&
                  cascade.map((c) => (
                    <div key={c.label}>
                      <span className="font-medium text-primary">{c.label}</span>{" "}
                      {c.likelihood === "will_plan"
                        ? "will plan after this apply"
                        : `plans if ${c.outputs?.join(", ") || "outputs"} change`}
                      {c.heldBy &&
                        ` — holds an unconfirmed ${c.heldBy.mocked ? "mocked " : ""}plan; the new plan waits behind it`}
                    </div>
                  ))}
              </div>
            </details>
          )}
        </div>

        {!mobile && (
          <div className="flex shrink-0 items-center gap-2">
            {actions}
            {planAgain}
            {(props.prevDecision || props.nextDecision) && (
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
        )}
      </div>

      {/* Phone: the actions dock above the shell's bottom navigation (56 px + the safe area), never
          over it — and only when there is an action, so a finished run leaves no empty strip. */}
      {mobile && hasActions && (
        <div className="fixed inset-x-0 bottom-[calc(56px+env(safe-area-inset-bottom))] z-30 flex items-center gap-2 border-t border-line bg-raised p-3">
          {actions}
        </div>
      )}

      {(unavailable.length > 0 || canAsk) && (
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          {unavailable.length > 0 && (
            <ul className="text-[13px] text-muted">
              {unavailable.map(([action, r, key], i) => (
                <Reason
                  key={key}
                  id={`${rid}-${key}`}
                  action={action}
                  reasons={r.reasons}
                  // One link per topic: Discard and Cancel blocked for the same reason share the first's.
                  help={unavailable.slice(0, i).some(([, prev]) => prev.help === r.help) ? undefined : r.help}
                />
              ))}
            </ul>
          )}
          {canAsk && (
            <Button size={mobile ? "touch" : "sm"} variant="secondary" onClick={props.onAskReview}>
              Ask for review
            </Button>
          )}
        </div>
      )}

      {error != null && !(errorAction === "confirm" && open) && (
        <ProblemBanner
          error={error}
          title={
            errorAction
              ? `The API refused to ${errorAction === "replan" ? "plan again" : errorAction}`
              : undefined
          }
        />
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
