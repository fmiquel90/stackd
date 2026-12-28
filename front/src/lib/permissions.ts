import { COMMANDS_MUTATING } from "@/api/resources";
import type { Environment, Role, Run, TierDef, User } from "@/api/types";
import type { DocTopic } from "./docs";

// What the viewer may do on a run, and why not (DESIGN §5.2). Mirrors the API's gates in order:
// can_apply (role, tier, destroy) → mock gate → fallback gate → four-eyes (api/app/runs/service.py,
// api/app/permissions.py). Computed from the *instance* permissions of /auth/me: the effective
// per-space membership is not readable by non-admins (AUDIT A2), so a refusal by the API is always
// shown verbatim on top of this.

const APPROVERS: Role[] = ["approver", "admin"];
const WRITERS: Role[] = ["writer", "approver", "admin"];

export interface ActionRight {
  /** The action applies to the run's current state (otherwise it is not rendered). */
  visible: boolean;
  /** Reasons the viewer cannot do it; empty = allowed. */
  reasons: string[];
  /**
   * The guide section that explains the viewer's first refusal (DESIGN §7, Help). Not for the gates
   * of `blockedForAll`: the bar's headline states those, and the run page's banner links their guide.
   */
  help?: DocTopic;
}

export interface FourEyes {
  /** Four-eyes applies to this env. */
  required: boolean;
  /** What makes it apply: the tier flag (fail-closed when the tier is missing), protected, opt-in. */
  because: string[];
  /** The run's human triggerer, who therefore cannot confirm (null: no human at its origin). */
  triggererId: string | null;
}

export interface RunRights {
  confirm: ActionRight;
  discard: ActionRight;
  cancel: ActionRight;
  /**
   * How "cancel" behaves: `cancel` ends the run at once (not claimed yet, or waiting on a human);
   * `stop` asks the worker executing it to stop (SPECS §4.1) — the run ends when it reports;
   * `stop_apply` is the same for a job holding apply credentials: needs the right to apply, and
   * leaves the infrastructure possibly partly changed.
   */
  cancelKind: "cancel" | "stop" | "stop_apply";
  replan: ActionRight;
  fourEyes: FourEyes;
  /** Gates that block *everyone* (mocks / fallback not allowed on this env). */
  blockedForAll: string[];
  /** Typed-name friction: four-eyes env or any destroy (DESIGN §5.2). */
  highRisk: boolean;
  /** "Needs you": unconfirmed and the viewer may confirm (discarding is not enough). */
  needsYou: boolean;
}

export function fourEyesOf(
  run: Pick<Run, "triggered_by" | "trigger_user_id">,
  env: Environment,
  tier: TierDef | undefined,
): FourEyes {
  const because: string[] = [];
  if (!tier) because.push(`tier ${env.tier} is missing from the catalog (four-eyes enforced)`);
  else if (tier.requires_four_eyes) because.push(`tier ${env.tier}`);
  if (env.protected) because.push("protected");
  if (env.require_second_pair_of_eyes) because.push("second pair of eyes");
  // A human triggerer: a manual run's, or a rollout member's — the rollout's creator, whom the API
  // also holds to four-eyes (api/app/runs/service.py `confirm_run`, SPECS §2.4).
  const human = run.triggered_by === "manual" || run.triggered_by === "rollout" ? run.trigger_user_id : null;
  return { required: because.length > 0, because, triggererId: human };
}

/** Why the viewer fails `can_apply` on the env (role, then tier), from instance permissions. */
export function applyReasonsOn(env: Environment, me: User): string[] {
  const reasons: string[] = [];
  if (me.disabled) reasons.push("your account is disabled");
  if (!APPROVERS.includes(me.role)) reasons.push("approver role required");
  else if (me.allowed_tiers.length === 0) reasons.push("no allowed tiers — you cannot confirm applies");
  else if (!me.allowed_tiers.includes(env.tier))
    reasons.push(
      `tier ${env.tier} is not in your allowed tiers (${[...me.allowed_tiers].sort().join(", ")})`,
    );
  return reasons;
}

export function runRights(run: Run, env: Environment, tier: TierDef | undefined, me: User): RunRights {
  const fourEyes = fourEyesOf(run, env, tier);
  const unconfirmed = run.state === "unconfirmed";

  const blockedForAll: string[] = [];
  if (run.used_mocks && !env.allow_mock_apply)
    blockedForAll.push("mocked inputs — apply is disabled on this environment (allow_mock_apply is off)");
  if (run.used_secret_fallback && !env.allow_fallback_apply)
    blockedForAll.push("a secret came from a fallback — apply is disabled (allow_fallback_apply is off)");

  const confirmReasons = applyReasonsOn(env, me);
  if (run.type === "destroy" && !me.can_destroy) confirmReasons.push("destroy permission required");
  confirmReasons.push(...blockedForAll);
  const ownRun = fourEyes.required && fourEyes.triggererId === me.id;
  if (ownRun) confirmReasons.push("you triggered this run; four-eyes requires someone else to confirm");

  const writerReasons = me.disabled
    ? ["your account is disabled"]
    : WRITERS.includes(me.role)
      ? []
      : ["writer role required"];

  // Stopping a job that holds apply credentials needs the right to start one (role, tier, destroy),
  // not the confirmation-only gates (mocks, four-eyes).
  const applyReasons = confirmReasons.filter(
    (r) => !blockedForAll.includes(r) && !r.startsWith("you triggered this run"),
  );
  const executing = ["preparing", "planning", "checking", "applying", "running"].includes(run.state);
  const holdsApply =
    run.state === "applying" ||
    (run.type === "command" && COMMANDS_MUTATING.includes(run.command?.name ?? ""));
  const cancelKind = executing ? (holdsApply ? "stop_apply" : "stop") : "cancel";

  // The refusal a help link explains: role, tier and destroy first, then four-eyes.
  const writerHelp: DocTopic | undefined = writerReasons.length ? "canApply" : undefined;
  const confirmHelp: DocTopic | undefined = applyReasons.length
    ? "canApply"
    : ownRun
      ? "fourEyes"
      : undefined;

  const confirm = { visible: unconfirmed, reasons: confirmReasons, help: confirmHelp };
  return {
    confirm,
    discard: { visible: unconfirmed, reasons: writerReasons, help: writerHelp },
    cancel: {
      visible: run.state === "queued" || run.state === "confirmed" || unconfirmed || executing,
      reasons: cancelKind === "stop_apply" ? [...writerReasons, ...applyReasons] : writerReasons,
      help: writerHelp ?? (cancelKind === "stop_apply" && applyReasons.length ? "canApply" : undefined),
    },
    cancelKind,
    replan: {
      visible: unconfirmed || ["finished", "failed", "discarded", "canceled"].includes(run.state),
      reasons: writerReasons,
      help: writerHelp,
    },
    fourEyes,
    blockedForAll,
    highRisk: run.type === "destroy" || fourEyes.required,
    needsYou: unconfirmed && confirmReasons.length === 0,
  };
}

/**
 * Who may still confirm, stated as a rule (names need AUDIT A3): "an approver with tier prod, other
 * than bob@dev.local". Null when nobody can (a gate blocks everyone) or the run is not waiting.
 */
export function whoMayConfirm(
  run: Run,
  env: Environment,
  rights: RunRights,
  triggererEmail?: string,
): string | null {
  if (run.state !== "unconfirmed" || rights.blockedForAll.length) return null;
  const parts = [`an approver with tier ${env.tier}`];
  if (run.type === "destroy") parts.push("and the destroy permission");
  if (rights.fourEyes.required && rights.fourEyes.triggererId) {
    const own = rights.confirm.reasons.some((r) => r.startsWith("you triggered this run"));
    parts.push(`other than ${triggererEmail ?? (own ? "you" : "the person who triggered it")}`);
  }
  return parts.join(" ");
}

/** "Needs you" for an env summary's primary run — the cell-level form of `runRights(...).needsYou`. */
export function needsYouOn(
  run: Run | null,
  env: Environment,
  tier: TierDef | undefined,
  me: User | null | undefined,
): boolean {
  return !!run && !!me && run.state === "unconfirmed" && runRights(run, env, tier, me).needsYou;
}
