import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type UseMutationResult,
} from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Check, Copy, MessageSquarePlus } from "lucide-react";
import { ApiError } from "@/api/client";
import { rollouts, runs } from "@/api/resources";
import type { CommentAnchor, Run, RunComment } from "@/api/types";
import { useSpaces } from "@/app/SpaceContext";
import { useHotkeys } from "@/app/keyboard";
import { PlanOptionsChips } from "@/components/PlanOptions";
import { refreshEnvironments, useSpaceEnvs, type EnvEntry } from "@/features/data/spaceEnvs";
import { LogViewer } from "@/identity/LogViewer";
import { PhaseRail } from "@/identity/PhaseRail";
import { PlanDiff } from "@/identity/PlanDiff";
import { ProvenanceBadge, isNotReal, parseProvenance } from "@/identity/ProvenanceBadge";
import { RunActionBar, endFriction, hasDockedActions, type RunAction } from "@/identity/RunActionBar";
import { lookOf } from "@/identity/StateBadge";
import { runRights, whoMayConfirm } from "@/lib/permissions";
import { buildSegments, checkEntries, failedSegment, runTimeline, type Segment } from "@/lib/phases";
import { isStalePlan } from "@/features/overview/attention";
import { countsFromSummary } from "@/lib/planParse";
import { describeRunError } from "@/lib/runErrors";
import { formatCounts, isTerminal, outcomeOf, planCounts } from "@/lib/runOutcome";
import { Button } from "@/ui/Button";
import { ConfirmPopover } from "@/ui/ConfirmPopover";
import { ErrorBoundary } from "@/ui/ErrorBoundary";
import { QueryError } from "@/ui/ProblemBanner";
import {
  Banner,
  Badge,
  EmptyState,
  HelpLink,
  RelativeTime,
  Skeleton,
  Table,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Td,
  Th,
} from "@/ui/primitives";
import { cn } from "@/ui/cn";
import { CheckList, CheckOutput, DefinedIn, type HookSettingsLinks } from "./CheckList";
import { CommentComposer, CommentThread, Discussion, commentLineKey, isRoot, lineKey } from "./comments";
import { useRunPage } from "./useRunPage";
import { shortId } from "@/lib/ids";
import { canApply, planOnlyKind } from "@/lib/envSummary";

// The run page (DESIGN §5.2): the decision first, then the evidence — plan, checks, logs, inputs,
// discussion. Every piece of on-screen state that matters is in the URL (?tab, ?line, ?plan_q).

type Tab = "plan" | "checks" | "logs" | "inputs" | "discussion";
const TABS: Tab[] = ["plan", "checks", "logs", "inputs", "discussion"];
const SEGMENT_NAME: Record<string, string> = {
  prepare: "Prepare",
  plan: "Plan",
  check: "Check",
  apply: "Apply",
  run: "Run",
  decision: "Decision",
};
const REASONS: Record<string, string> = {
  active_run: "another run is active on this environment",
  env_locked: "the environment is locked",
  no_compatible_worker: "no worker is compatible with this environment",
  apply_affinity_hold: "the apply is reserved for the worker that planned it (affinity window)",
  claim_backoff: "a transient failure preparing its job — it is retried after a backoff",
};
const WORKER_REASONS = new Set(["no_compatible_worker", "apply_affinity_hold", "claim_backoff"]);

const sha7 = (s: string | null | undefined) => (s ? s.slice(0, 7) : "?");
const envLabel = (e: EnvEntry) => `${e.stack.name}/${e.env.name}`;

/** "a, b and c": input names as the code spells them, without tofu's `TF_VAR_`. */
function InputNames({ names }: { names: string[] }) {
  return names.map((n, i) => (
    <span key={n}>
      {i > 0 && (i === names.length - 1 ? " and " : ", ")}
      <span className="font-data">{n.replace(/^TF_VAR_/, "")}</span>
    </span>
  ));
}

/** "unconfirmed, mocked", "applying" — a run's state in a few words, for banners about another run. */
function stateWords(r: Run): string {
  const look = lookOf(r.state, outcomeOf(r)).label.toLowerCase();
  return r.used_mocks ? `${look}, mocked` : look;
}

const PLAN_ONLY_LABEL = { pr: "PR plan", drift: "Drift check", bulk: "Bulk plan" };

export function RunPage() {
  const { runId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const d = useRunPage(runId);
  // The rollout the run belongs to (SPECS §21): its level, and whether it was confirmed under the
  // rollout's approval rather than by its approver on this plan.
  const rolloutId = d.run?.rollout_id ?? null;
  const rollout = useQuery({
    queryKey: ["rollout", rolloutId],
    queryFn: () => rollouts.get(rolloutId!),
    enabled: !!rolloutId,
  });
  const rolloutMember = rollout.data?.members.find((m) => m.run_id === runId);
  const space = useSpaceEnvs(d.stack?.space_id, d.me);
  // The runs this one triggered, by id: the space holds those that still decide their environment's
  // state; an older one is read on its own, so that its link names its environment.
  const spaceRuns = new Map(space.entries.flatMap((e) => e.runs.map((r) => [r.id, r] as const)));
  const olderTriggered = useQueries({
    queries: (space.loaded ? (d.run?.triggered_run_ids ?? []) : [])
      .filter((id) => !spaceRuns.has(id))
      .map((id) => ({ queryKey: ["run", id], queryFn: () => runs.get(id), staleTime: 60_000 })),
  });
  const { list: spaces } = useSpaces();
  const [resourceDraft, setResourceDraft] = useState<string | null>(null);
  const [lineDraft, setLineDraft] = useState<{
    phase: string;
    seq: number;
    idx: number;
    snippet: string;
  } | null>(null);
  const [reviewDraft, setReviewDraft] = useState<string | null>(null);
  const [revealKey, setRevealKey] = useState(0);

  const { run, env, stack, me } = d;
  const model = d.logModel;

  const rights = run && env && me ? runRights(run, env, d.tier, me) : null;
  if (rights && run && run.type !== "tracked" && run.type !== "destroy") rights.replan.visible = false;
  const outcome = run ? outcomeOf(run) : null;

  const defaultTab: Tab = !run
    ? "plan"
    : run.state === "failed"
      ? "logs"
      : ["queued", "preparing", "planning", "checking", "confirmed", "applying", "running"].includes(
            run.state,
          )
        ? "logs"
        : "plan";
  const tab = (TABS as string[]).includes(params.get("tab") ?? "") ? (params.get("tab") as Tab) : defaultTab;
  const setParam = (patch: Record<string, string | null>, replace = true) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === "") next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace });
  };

  /* ---------- actions ---------- */
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["run", runId] });
    if (env) qc.invalidateQueries({ queryKey: ["env-runs", env.id] });
    refreshEnvironments(qc);
  };
  const confirm = useMutation({ mutationFn: () => runs.confirm(runId), onSuccess: refresh });
  const discard = useMutation({ mutationFn: () => runs.discard(runId), onSuccess: refresh });
  const cancel = useMutation({ mutationFn: () => runs.cancel(runId), onSuccess: refresh });
  const replan = useMutation({
    mutationFn: async () => {
      if (!run || !env) throw new Error("run not loaded");
      if (run.state === "unconfirmed") await runs.discard(run.id);
      // A re-plan keeps the run's targets / replace addresses (SPECS §3.5).
      return runs.trigger(env.id, run.type === "destroy" ? "destroy" : "tracked", false, run.plan_options);
    },
    onSuccess: (r) => navigate(`/runs/${r.id}`),
  });
  const mutations: Record<RunAction, UseMutationResult<unknown, Error, void>> = {
    confirm,
    discard,
    cancel,
    replan,
  };
  // One action at a time: starting one clears the previous refusal, so the error shown is its own.
  const act = (action: RunAction) => {
    for (const [k, m] of Object.entries(mutations)) if (k !== action) m.reset();
    mutations[action].mutate();
  };
  const errorAction = (Object.keys(mutations) as RunAction[]).find((k) => mutations[k].error) ?? null;
  const actionError = errorAction ? mutations[errorAction].error : null;

  /* ---------- next decision ---------- */
  const decisions = space.needsYou.map((e) => e.summary.primary!.id);
  const at = decisions.indexOf(runId);
  const others = decisions.filter((id) => id !== runId);
  const nextDecision = at >= 0 ? decisions[at + 1] : others[0];
  const prevDecision = at > 0 ? decisions[at - 1] : undefined;

  const clickAction = (action: string) =>
    document
      .querySelector<HTMLButtonElement>(
        `[data-action="${action}"]:not(:disabled):not([aria-disabled="true"])`,
      )
      ?.click();
  useHotkeys(
    {
      c: () => clickAction("confirm"),
      // Shift+D / Shift+X: ending a run is never one bare key away (a stray `d` while reading).
      D: () => clickAction("discard"),
      X: () => clickAction("cancel"),
      "/": () =>
        document
          .querySelector<HTMLInputElement>(`[data-search="${tab === "logs" ? "logs" : "plan"}"]`)
          ?.focus(),
      "]": () => nextDecision && navigate(`/runs/${nextDecision}?tab=plan`),
      "[": () => prevDecision && navigate(`/runs/${prevDecision}?tab=plan`),
      ...Object.fromEntries(TABS.map((t, i) => [String(i + 1), () => setParam({ tab: t })])),
    },
    !!run,
  );

  const loadError = (!run && d.runError) || (run && !env && d.envError) || null;
  if (d.runError instanceof ApiError && (d.runError.status === 404 || d.runError.status === 403)) {
    return (
      <EmptyState title="Run not found">
        This run does not exist, or it belongs to a space you are not a member of.{" "}
        <Link to="/" className="link">
          Go to the overview
        </Link>
      </EmptyState>
    );
  }
  if (loadError) {
    // Any other failure (5xx, network, malformed id): say so, with a way forward — never a skeleton
    // that waits forever.
    return (
      <div className="flex max-w-[860px] flex-col gap-4">
        <h1 className="text-title font-semibold">
          Run <span className="font-data text-[14px] font-normal text-muted">{shortId(runId)}</span>
        </h1>
        <QueryError error={loadError} title="This run could not be loaded" onRetry={d.refetchRun}>
          {" "}
          <Link to="/" className="link">
            Go to the overview
          </Link>
        </QueryError>
      </div>
    );
  }
  if (!run || !env || !rights || !me) return <RunSkeleton />;

  // A failed-at-check run has a plan but no recorded summary: count it from the printed plan.
  const counts = planCounts(run) ?? countsFromSummary(d.parsed?.summary ?? null);
  // Confirmed by the system under a rollout's approval: the approver never saw this plan.
  const confirmerEmail =
    run.confirmed_via === "rollout"
      ? `${d.emailOf(run.confirmed_by_user_id) ?? "the approver"} (rollout approval)`
      : d.emailOf(run.confirmed_by_user_id);
  const triggererEmail = d.emailOf(run.trigger_user_id);
  const iTriggered = run.trigger_user_id === me.id;
  const segments = buildSegments(run, model.durations, confirmerEmail ?? undefined);
  const destroyed = d.parsed?.resources.filter((r) => r.action === "destroy").map((r) => r.address) ?? [];
  const replaced = d.parsed?.resources.filter((r) => r.action === "replace").map((r) => r.address) ?? [];
  const checks = checkEntries(run.check_results);
  const failing = checks.find((c) => c.status === "fail");
  const failedHooks = checks.filter((c) => c.status === "fail").map((c) => c.name);
  const provenance = Object.entries(run.variable_provenance ?? {}).map(([name, p]) => ({
    name,
    p: parseProvenance(p),
  }));
  const mocked = provenance.filter((x) => x.p.kind === "mock").map((x) => x.name);
  const withheld = provenance.filter((x) => x.p.kind === "withheld").map((x) => x.name);
  const openThreads = d.threads.filter((c) => isRoot(c) && !c.resolved).length;
  const stale = isStalePlan(run, env);
  const spaceName = spaces.find((s) => s.id === stack?.space_id)?.name;
  const stackPath =
    stack && spaceName
      ? `/s/${encodeURIComponent(spaceName)}/stacks/${encodeURIComponent(stack.name)}`
      : null;
  const envPath = stackPath ? `${stackPath}/envs/${encodeURIComponent(env.name)}` : null;
  const target = stack ? `${stack.name}/${env.name}` : env.name;
  const entryOf = (envId: string) => space.entries.find((e) => e.env.id === envId);
  const runLabel = (r: Run) => {
    const e = entryOf(r.environment_id);
    return e ? `${envLabel(e)} run ${shortId(r.id)}` : `run ${shortId(r.id)}`;
  };
  const sameEnvRuns = entryOf(env.id)?.runs ?? [];
  const planUnavailable = !!d.logsError && run.state === "unconfirmed";

  // Where a failed run's logs should open: the first error line, else the failing hook's section.
  const failingHookStart = model.sections.find(
    (sec) => sec.section && failedHooks.some((h) => sec.section === `hook:${h}`),
  );
  const firstErrorId =
    model.firstError >= 0
      ? model.lines[model.firstError].id
      : failingHookStart
        ? (model.lines[failingHookStart.start]?.id ?? null)
        : null;
  const jumpToError = () => {
    if (!firstErrorId) return;
    setParam({ tab: "logs", line: firstErrorId }, false);
    setRevealKey((k) => k + 1);
  };
  // v2.1: the rail is the page's navigation (master–detail): a segment shows its own evidence.
  const openSegment = (s: Segment) => {
    if (s.key === "plan" || s.key === "decision") return setParam({ tab: "plan", line: null }, false);
    if (s.key === "check") return setParam({ tab: "checks", line: null }, false);
    setParam({ tab: "logs", line: model.lines.find((l) => l.phase === s.logPhase)?.id ?? null }, false);
  };
  const lineParam = params.get("line");
  const selectedSegment: Segment["key"] | null =
    tab === "plan"
      ? segments.some((s) => s.key === "decision" && s.status === "waiting")
        ? "decision"
        : "plan"
      : tab === "checks"
        ? "check"
        : tab === "logs"
          ? (segments.find((s) => s.logPhase && lineParam?.startsWith(`${s.logPhase}.`))?.key ??
            [...segments]
              .reverse()
              .find((s) => s.logPhase && s.status !== "pending" && !s.status.startsWith("not"))?.key ??
            null)
          : null;
  const threadsByLine = new Map<string, RunComment[]>();
  for (const c of d.threads) {
    const k = isRoot(c) ? commentLineKey(c) : null;
    if (k) threadsByLine.set(k, [...(threadsByLine.get(k) ?? []), c]);
  }
  const repliesOf = (id: string) => d.threads.filter((c) => c.parent_id === id);
  const resourceThreads = (address: string) =>
    d.threads.filter((c) => isRoot(c) && c.anchor?.kind === "resource" && c.anchor.address === address);
  const anchorHref = (a: CommentAnchor): string | null => {
    if (a.kind === "resource" && a.address) return `?tab=plan&plan_q=${encodeURIComponent(a.address)}`;
    const line = model.lines.find((l) => l.phase === a.phase && l.seq === a.seq && l.idx === a.line_start);
    return line ? `?tab=logs&line=${encodeURIComponent(line.id)}` : null;
  };
  const hookLinks: HookSettingsLinks = {
    stack: stackPath && stack ? { href: `${stackPath}?tab=settings&sub=hooks`, label: stack.name } : null,
    env: envPath ? { href: `${envPath}?tab=settings&sub=hooks`, label: target } : null,
  };

  /* ---------- the queue: what holds a queued run ---------- */
  const holder =
    run.state === "queued"
      ? (d.blocker ??
        (run.blocked_by_run_id === undefined
          ? sameEnvRuns.find((r) => r.id !== run.id && !isTerminal(r.state) && r.state !== "queued")
          : undefined) ??
        null)
      : null;
  const reason = d.queueEntry?.blocking_reason ?? null;
  const queuedFor: "environment" | "worker" | null =
    run.state !== "queued"
      ? null
      : holder || reason === "active_run" || reason === "env_locked"
        ? "environment"
        : reason && WORKER_REASONS.has(reason)
          ? "worker"
          : d.queueEntry && d.queueLoaded
            ? "worker"
            : null;
  /* ---------- an unconfirmed run with runs queued behind it ---------- */
  const behind =
    run.state === "unconfirmed"
      ? (d.waiting ??
        (run.waiting_run_ids === undefined
          ? [...sameEnvRuns]
              .filter((r) => r.id !== run.id && r.state === "queued")
              .sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
          : run.waiting_run_ids.length
            ? ({ id: run.waiting_run_ids[0] } as Partial<Run> as Run)
            : undefined) ??
        null)
      : null;
  // Worth discarding a mocked plan for: a plan to apply, not a pull request's or a drift check.
  const realPlanBehind = run.used_mocks && !!behind && canApply(behind);
  const canDiscard = rights.discard.visible && rights.discard.reasons.length === 0;
  const discardButton = (label: string) => {
    const btn = (
      <Button size="sm" loading={discard.isPending}>
        {label}
      </Button>
    );
    return endFriction(run, env, rights, me.id) ? (
      <ConfirmPopover
        trigger={btn}
        question={
          <>
            Discard this plan on <span className="font-medium">{target}</span>? Nothing is applied, and the
            run waiting behind it can start.
          </>
        }
        confirmLabel="Discard plan"
        cancelLabel="Keep it"
        onConfirm={() => act("discard")}
      />
    ) : (
      <Button size="sm" loading={discard.isPending} onClick={() => act("discard")}>
        {label}
      </Button>
    );
  };

  /* ---------- downstream and upstream runs ---------- */
  const cascade = d.cascade.map((c) => {
    const p = c.envId ? entryOf(c.envId)?.summary.primary : null;
    return p && p.state === "unconfirmed" ? { ...c, heldBy: { runId: p.id, mocked: p.used_mocks } } : c;
  });
  const triggeredIds =
    run.triggered_run_ids ??
    space.entries.flatMap((e) => e.runs.filter((r) => r.parent_run_id === run.id).map((r) => r.id));
  const triggered = triggeredIds.map((id) => {
    const r = spaceRuns.get(id) ?? olderTriggered.find((q) => q.data?.id === id)?.data;
    return { id, label: r ? runLabel(r) : `run ${shortId(id)}`, href: `/runs/${id}` };
  });
  const parent = d.parent;
  const parentEntry = parent ? entryOf(parent.environment_id) : undefined;
  const parentLabel = parentEntry ? envLabel(parentEntry) : null;
  const origin: ReactNode =
    run.triggered_by === "dependency" && parent ? (
      parent.confirmed_by_user_id === me.id ? (
        <>
          your apply of{" "}
          <Link to={`/runs/${parent.id}`} className="link">
            {parentLabel ?? `run ${shortId(parent.id)}`}
          </Link>
        </>
      ) : (
        <>
          the apply of{" "}
          <Link to={`/runs/${parent.id}`} className="link">
            {parentLabel ?? `run ${shortId(parent.id)}`}
          </Link>
        </>
      )
    ) : null;

  /* ---------- mocks, said once, in plain words ---------- */
  const ups = d.mockUpstreams;
  const mockTitle = (
    <>
      This plan used a placeholder for {mocked.length ? <InputNames names={mocked} /> : "an input"}
      {ups.length === 1
        ? ` because ${ups[0].label} had no real value yet.`
        : ups.length > 1
          ? " because an upstream environment had no real value yet."
          : "."}
    </>
  );
  const upstreamStatus = ups.map((u) => {
    const e = entryOf(u.envId);
    const p = e?.summary.primary;
    return (
      <li key={u.envId}>
        <span className="font-medium">{u.label}</span>:{" "}
        {p ? (
          <Link to={`/runs/${p.id}`} className="link">
            {lookOf(p.state, outcomeOf(p)).label.toLowerCase()} (run {shortId(p.id)})
          </Link>
        ) : (
          "never applied"
        )}
      </li>
    );
  });

  const staleNote = stale ? (
    <>
      Applies <span className="font-data">{sha7(run.commit_sha)}</span> — the branch is now at{" "}
      <span className="font-data">{sha7(env.head_sha)}</span>
      {env.commits_ahead ? ` (${env.commits_ahead} commit${env.commits_ahead > 1 ? "s" : ""} ahead)` : ""}.
    </>
  ) : null;
  const replanHint =
    env.head_sha && run.commit_sha
      ? env.head_sha.startsWith(run.commit_sha) || run.commit_sha.startsWith(env.head_sha)
        ? `Plan again plans ${env.branch} at its head — ${sha7(run.commit_sha)}, the same commit as this run.${
            outcome === "failed" ? " Push a fix first if the failure comes from the code." : ""
          }`
        : `Plan again plans ${env.branch} at its head, ${sha7(env.head_sha)} (this run planned ${sha7(run.commit_sha)}).`
      : `Plan again plans the head of ${env.branch}.`;

  const runError = describeRunError(run.error);
  const timeline = runTimeline(run, model.durations);
  const docked = hasDockedActions(rights);

  return (
    <div
      className={cn(
        "-m-4 flex flex-col md:pb-0 lg:-m-6",
        // Phone: room for the docked action bar, which sits above the bottom navigation.
        docked ? "max-md:pb-[calc(96px+env(safe-area-inset-bottom))]" : "max-md:pb-4",
      )}
    >
      {/* ---------- identity ---------- */}
      <header className="flex flex-col gap-1.5 px-4 pt-5 pb-4 lg:px-6">
        <h1 className="flex flex-wrap items-baseline gap-x-2 text-title font-semibold">
          {envPath ? (
            <Link to={envPath} className="hover:underline">
              {stack?.name} / {env.name}
            </Link>
          ) : (
            "…"
          )}{" "}
          <span className="font-data text-[14px] font-normal text-muted">run {shortId(run.id)}</span>
          {run.type !== "tracked" && (
            <Badge
              tone={run.type === "destroy" ? "failed" : "neutral"}
              glyph={run.type === "destroy" ? "−" : undefined}
            >
              {run.type === "proposed"
                ? PLAN_ONLY_LABEL[planOnlyKind(run)]
                : run.type.charAt(0).toUpperCase() + run.type.slice(1)}
            </Badge>
          )}
        </h1>
        {/* < 768 px: one condensed line (sha · age · trigger · message), DESIGN §5.2. */}
        <p className="flex items-center gap-x-2 gap-y-0.5 overflow-hidden text-[13px] whitespace-nowrap text-muted md:flex-wrap md:whitespace-normal">
          {run.commit_sha ? (
            <span className="inline-flex items-center gap-0.5">
              <span className="font-data" title={run.commit_sha}>
                {sha7(run.commit_sha)}
              </span>
              <CopySha value={run.commit_sha} />
            </span>
          ) : (
            <span className="font-data">—</span>
          )}
          {run.commit_message && (
            <span className="min-w-0 truncate text-primary max-md:order-last">“{run.commit_message}”</span>
          )}
          {run.commit_author && <span className="max-md:hidden">· {run.commit_author}</span>}
          <span className="max-md:hidden">
            · branch <span className="font-medium text-primary">{env.branch}</span>
          </span>
          <span className="shrink-0">
            ·{" "}
            {run.triggered_by === "manual" ? (
              `triggered by ${iTriggered ? "you" : (triggererEmail ?? "a user")}`
            ) : run.triggered_by === "dependency" && parent ? (
              <>
                via dependency →{" "}
                <Link to={`/runs/${parent.id}`} className="link">
                  run {shortId(parent.id)}
                  {parentLabel ? ` of ${parentLabel}` : ""}
                </Link>
              </>
            ) : (
              `via ${run.triggered_by === "schedule" ? "drift check" : run.triggered_by}`
            )}
          </span>
          {rollout.data && (
            <span className="max-md:hidden">
              · part of{" "}
              <Link className="link" to={`/rollouts/${rollout.data.id}`}>
                rollout {rollout.data.name}
              </Link>
              {rolloutMember ? ` · level ${rolloutMember.level}` : ""}
            </span>
          )}
          {run.bulk_plan_id && (
            <span>
              · part of a{" "}
              <Link className="link" to={`/bulk-plans/${run.bulk_plan_id}`}>
                bulk plan
              </Link>
            </span>
          )}
          {run.state === "queued" ? (
            <span className="shrink-0">· {timeline[0]}</span>
          ) : (
            <>
              <span className="shrink-0">
                · <RelativeTime value={run.created_at} />
              </span>
              {timeline.length > 0 && <span className="max-md:hidden">· {timeline.join(" · ")}</span>}
            </>
          )}
          {run.command && (
            <span className="font-data max-md:hidden">
              · {run.command.name} {run.command.args.join(" ")}
            </span>
          )}
        </p>
        <PlanOptionsChips options={run.plan_options} />
      </header>

      {/* ---------- decision ---------- */}
      <RunActionBar
        className="z-20 md:sticky md:top-0"
        run={run}
        env={env}
        stackName={stack?.name}
        rights={rights}
        me={me}
        triggerer={iTriggered ? "you" : triggererEmail}
        confirmer={confirmerEmail}
        endedBy={run.ended_by_user_id === me.id ? "you" : d.emailOf(run.ended_by_user_id)}
        origin={origin}
        whoMayConfirm={whoMayConfirm(run, env, rights, iTriggered ? "you" : (triggererEmail ?? undefined))}
        cascade={cascade}
        triggered={triggered}
        destroyed={destroyed}
        replaced={replaced}
        instanceCaveat={spaces.length > 1}
        queuedFor={queuedFor}
        planUnavailable={planUnavailable}
        staleNote={staleNote}
        replanHint={replanHint}
        pending={{
          confirm: confirm.isPending,
          discard: discard.isPending,
          cancel: cancel.isPending,
          replan: replan.isPending,
        }}
        error={actionError}
        errorAction={errorAction}
        onConfirm={() => act("confirm")}
        onDiscard={() => act("discard")}
        onCancel={() => act("cancel")}
        onReplan={() => act("replan")}
        onAskReview={() => {
          const who = whoMayConfirm(run, env, rights, iTriggered ? "me" : (triggererEmail ?? undefined));
          setReviewDraft(
            `Review requested: this plan on ${target} needs ${who ?? "an approver"} to confirm it. @`,
          );
          setParam({ tab: "discussion" }, false);
        }}
        prevDecision={prevDecision ? `/runs/${prevDecision}?tab=plan` : null}
        nextDecision={nextDecision ? `/runs/${nextDecision}?tab=plan` : null}
      />

      {/* ---------- banners ---------- */}
      <div className="flex flex-col gap-2 px-4 pt-3 lg:px-6">
        {run.cancel_requested_at &&
          ["preparing", "planning", "checking", "applying", "running"].includes(run.state) && (
            <Banner title="Stop requested — waiting for the worker.">
              The worker interrupts the tool as a Ctrl-C would: tofu finishes the operation in flight,
              releases the state lock and exits. The run ends when the worker reports it.
            </Banner>
          )}
        {outcome === "failed_during_apply" && (
          <Banner
            tone="failed"
            role="alert"
            title={
              run.error === "canceled_during_apply"
                ? "Stopped during apply on request — infrastructure may be partially changed."
                : "Failed during apply — infrastructure may be partially changed."
            }
            action={
              firstErrorId && (
                <Button size="sm" onClick={jumpToError}>
                  Jump to first error
                </Button>
              )
            }
          >
            {run.error === "canceled_during_apply" ? (
              "Review what was applied before planning again; a new plan will show the remainder."
            ) : runError ? (
              <span title={run.error ?? undefined}>
                {runError.title}
                {runError.detail ? `. ${runError.detail}` : ""}
              </span>
            ) : null}
          </Banner>
        )}
        {outcome === "failed" && (
          // v2.1: the bar above already says "Failed at <segment>, nothing applied"; the banner carries
          // only what it adds — which check or error, its output, and the way to it.
          <Banner
            tone="failed"
            title={
              failing ? (
                <>
                  <span className="font-semibold">{failing.name}</span> failed
                  {failing.stage ? ` at ${failing.stage}` : ""}
                </>
              ) : runError ? (
                <span title={run.error ?? undefined}>{runError.title}</span>
              ) : (
                `Failed at ${
                  SEGMENT_NAME[
                    failedSegment(
                      run,
                      segments.map((s) => s.key),
                    )
                  ]
                }`
              )
            }
            action={
              firstErrorId && (
                <Button size="sm" onClick={jumpToError}>
                  Jump to first error
                </Button>
              )
            }
          >
            {failing ? (
              <div className="flex flex-col gap-1.5">
                <CheckOutput check={failing} />
                {failing.output && failing.detail && (
                  <span className="font-data text-[13px] text-muted">{failing.detail}</span>
                )}
                <DefinedIn check={failing} links={hookLinks} />
              </div>
            ) : (
              runError?.detail
            )}
          </Banner>
        )}
        {stale && (
          <Banner
            inline
            title={
              <>
                Plan computed on <span className="font-data">{sha7(run.commit_sha)}</span>. The branch head is
                now <span className="font-data">{sha7(env.head_sha)}</span>
                {env.commits_ahead
                  ? ` (${env.commits_ahead} commit${env.commits_ahead > 1 ? "s" : ""} ahead)`
                  : " (ahead)"}
                .
              </>
            }
            action={
              rights.replan.visible && (
                <Button
                  size="sm"
                  disabled={rights.replan.reasons.length > 0}
                  loading={replan.isPending}
                  onClick={() => act("replan")}
                >
                  Re-plan on head
                </Button>
              )
            }
          >
            Confirming still applies exactly <span className="font-data">{sha7(run.commit_sha)}</span>.
          </Banner>
        )}
        {holder && (
          <Banner
            tone={holder.used_mocks && holder.state === "unconfirmed" ? "mock" : "info"}
            title={
              <>
                Waiting for{" "}
                <Link to={`/runs/${holder.id}`} className="link">
                  run {shortId(holder.id)}
                </Link>{" "}
                ({stateWords(holder)}) to finish — it holds this environment.
              </>
            }
          >
            {holder.state === "unconfirmed"
              ? holder.used_mocks && !env.allow_mock_apply
                ? "That plan used placeholder values and cannot be applied here. Discarding it lets this run start."
                : "It waits for a decision: this run starts once it is confirmed, discarded or canceled."
              : "This run starts once it finishes."}
          </Banner>
        )}
        {!holder && reason && (
          <Banner title={`Waiting: ${REASONS[reason] ?? reason}.`}>
            <Link to="/queue" className="link">
              Open the queue
            </Link>
          </Banner>
        )}
        {behind && (
          <Banner
            tone={realPlanBehind ? "mock" : "info"}
            title={
              realPlanBehind ? (
                <>
                  A plan with real inputs (
                  <Link to={`/runs/${behind.id}`} className="link">
                    run {shortId(behind.id)}
                  </Link>
                  ) is waiting behind this run.
                </>
              ) : (
                <>
                  <Link to={`/runs/${behind.id}`} className="link">
                    Run {shortId(behind.id)}
                  </Link>{" "}
                  is queued behind this one.
                </>
              )
            }
            action={realPlanBehind && canDiscard ? discardButton("Discard this run") : undefined}
          >
            {realPlanBehind
              ? "Discard this one to let it run."
              : "It starts once this run is confirmed, discarded or canceled."}
          </Banner>
        )}
        {run.used_mocks && (
          <Banner tone="mock" title={mockTitle}>
            <div className="flex flex-col gap-1">
              {upstreamStatus.length > 0 && <ul>{upstreamStatus}</ul>}
              {run.state === "unconfirmed" && (
                <span>
                  {env.allow_mock_apply
                    ? "This environment allows applying a plan with placeholder values."
                    : `It cannot be applied here. Discard it, then plan again once ${
                        ups.length === 1 ? ups[0].label : "the upstream environment"
                      } has a real value.`}{" "}
                  <HelpLink topic="mocks">How mocks work</HelpLink>
                </span>
              )}
            </div>
          </Banner>
        )}
        {withheld.length > 0 && (
          <Banner
            title={
              <>
                This plan did not get {withheld.length === 1 ? "a secret" : `${withheld.length} secrets`}:{" "}
                <InputNames names={withheld} />.
              </>
            }
          >
            A pull request’s plan never gets secrets, as its code is not reviewed yet. It can fail, or show
            changes that are not real. The plan made after the merge gets them all.{" "}
            <HelpLink topic="pullRequestSecrets">Secrets and pull requests</HelpLink>
          </Banner>
        )}
        {run.used_secret_fallback && (
          <Banner tone="decision" title="A secret came from a fallback, not the real source.">
            {run.state === "unconfirmed"
              ? env.allow_fallback_apply
                ? "This environment allows applying it."
                : "It cannot be applied on this environment."
              : null}{" "}
            <HelpLink topic="secretFallback">How secret fallbacks work</HelpLink>
          </Banner>
        )}
      </div>

      {/* ---------- evidence ---------- */}
      <div className="flex gap-8 px-4 pt-5 pb-6 lg:px-6">
        <aside className="hidden w-56 shrink-0 lg:block">
          <div className="sticky top-40">
            <ErrorBoundary what="The phase rail" resetKey={runId}>
              <PhaseRail segments={segments} onSelect={openSegment} selected={selectedSegment} />
            </ErrorBoundary>
          </div>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <div className="lg:hidden">
            <ErrorBoundary what="The phase rail" resetKey={runId}>
              <PhaseRail
                variant="horizontal"
                segments={segments}
                onSelect={openSegment}
                selected={selectedSegment}
              />
            </ErrorBoundary>
          </div>
          <Tabs value={tab} onValueChange={(v) => setParam({ tab: v, line: null }, false)}>
            <ScrollFade>
              <TabsList>
                <TabsTrigger value="plan">
                  Plan{" "}
                  <span className="font-data text-[13px] text-muted">
                    {counts ? formatCounts(counts) : "—"}
                  </span>
                </TabsTrigger>
                <TabsTrigger value="checks">
                  Checks{" "}
                  <span className="text-[13px] font-normal text-muted tabular-nums">
                    {checkCounts(checks)}
                  </span>
                </TabsTrigger>
                <TabsTrigger value="logs">
                  Logs
                  {model.errorCount > 0 && (
                    <span className="text-[13px] text-st-failed tabular-nums">✕ {model.errorCount}</span>
                  )}
                </TabsTrigger>
                <TabsTrigger value="inputs">
                  Inputs{" "}
                  {mocked.length > 0 && (
                    <span className="text-[13px] text-mocked tabular-nums">◆ {mocked.length}</span>
                  )}
                </TabsTrigger>
                <TabsTrigger value="discussion">
                  Discussion{" "}
                  {openThreads > 0 && (
                    <span className="text-[13px] font-normal text-muted tabular-nums">
                      {openThreads} open
                    </span>
                  )}
                </TabsTrigger>
              </TabsList>
            </ScrollFade>

            <TabsContent value="plan" className="pt-4">
              <h2 className="sr-only">Plan</h2>
              {d.logsError ? (
                // The plan is read from the logs: their failure is not an absence of plan.
                <QueryError
                  error={d.logsError}
                  title={planUnavailable ? "Plan unavailable — do not confirm blind" : "Plan unavailable"}
                  onRetry={d.refetchLogs}
                />
              ) : d.logsLoading ? (
                <div className="flex flex-col gap-2" aria-busy="true">
                  <span className="sr-only">Loading the plan…</span>
                  <Skeleton className="h-7 w-40" />
                  <Skeleton className="h-24 w-full" />
                </div>
              ) : (
                <ErrorBoundary what="The plan" resetKey={runId}>
                  <PlanDiff
                    lines={d.planText}
                    counts={counts}
                    query={params.get("plan_q") ?? ""}
                    onQueryChange={(q) => setParam({ plan_q: q })}
                    searchId="plan"
                    emptyHint={
                      <>
                        {run.state === "failed"
                          ? "The run failed before the plan output was produced."
                          : ["queued", "preparing", "planning"].includes(run.state)
                            ? "The plan is not computed yet."
                            : "This run produced no plan output."}{" "}
                        <button
                          type="button"
                          className="link"
                          onClick={() => setParam({ tab: "logs" }, false)}
                        >
                          Open the logs
                        </button>
                      </>
                    }
                    resourceAction={(r) => {
                      const n = resourceThreads(r.address).length;
                      return (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={(e) => {
                            e.preventDefault();
                            setResourceDraft(r.address);
                          }}
                          icon={<MessageSquarePlus size={13} aria-hidden />}
                          aria-label={`Comment on ${r.address}`}
                        >
                          {n > 0 ? `${n}` : ""}
                        </Button>
                      );
                    }}
                    renderAfterResource={(r) => {
                      // Threads and the composer sit at the resource's own row, not atop the pane.
                      const roots = resourceThreads(r.address);
                      const drafting = resourceDraft === r.address;
                      if (!roots.length && !drafting) return null;
                      return (
                        <div className="my-1.5 flex flex-col gap-2 border-l-2 border-line pl-3">
                          {roots.map((root) => (
                            <CommentThread
                              key={root.id}
                              runId={run.id}
                              root={root}
                              replies={repliesOf(root.id)}
                              meId={me.id}
                              hideAnchor
                            />
                          ))}
                          {drafting && (
                            <CommentComposer
                              runId={run.id}
                              anchor={{ kind: "resource", address: r.address, action: r.action }}
                              placeholder={`Comment on ${r.address}…`}
                              autoFocus
                              onPosted={() => setResourceDraft(null)}
                              onCancel={() => setResourceDraft(null)}
                            />
                          )}
                        </div>
                      );
                    }}
                  />
                </ErrorBoundary>
              )}
            </TabsContent>

            <TabsContent value="checks" className="pt-4">
              <h2 className="sr-only">Checks</h2>
              {checks.length ? (
                <ErrorBoundary what="The checks" resetKey={runId}>
                  <CheckList checkResults={run.check_results} hookLinks={hookLinks} />
                </ErrorBoundary>
              ) : (
                <EmptyState title="No hook checks ran for this run." />
              )}
            </TabsContent>

            <TabsContent value="logs" className="pt-4">
              <h2 className="sr-only">Logs</h2>
              {d.logsError ? (
                <QueryError error={d.logsError} title="Logs unavailable" onRetry={d.refetchLogs} />
              ) : (
                <ErrorBoundary what="The logs" resetKey={runId}>
                  <LogViewer
                    chunks={d.logs}
                    live={!outcome}
                    failedHooks={failedHooks}
                    initialLine={lineParam ?? (run.state === "failed" ? firstErrorId : null)}
                    revealPage={!!lineParam}
                    revealKey={revealKey}
                    errorLine={firstErrorId}
                    searchId="logs"
                    loading={d.logsLoading}
                    onLineLink={(id) => {
                      setParam({ tab: "logs", line: id });
                      const url = new URL(window.location.href);
                      url.searchParams.set("tab", "logs");
                      url.searchParams.set("line", id);
                      void navigator.clipboard?.writeText(url.toString());
                    }}
                    lineAction={(l) => (
                      <button
                        type="button"
                        aria-label={`Comment on line ${l.id}`}
                        // 44 px hit area on touch screens; the glyph stays small.
                        className="relative rounded-base p-0.5 text-muted pointer-coarse:after:absolute pointer-coarse:after:-inset-3 hover:bg-raised hover:text-primary"
                        onClick={() =>
                          setLineDraft({
                            phase: l.phase,
                            seq: l.seq,
                            idx: l.idx,
                            snippet: l.msg.slice(0, 120),
                          })
                        }
                      >
                        <MessageSquarePlus size={13} strokeWidth={1.5} aria-hidden />
                      </button>
                    )}
                    renderAfterLine={(l) => {
                      const k = lineKey(l.phase, l.seq, l.idx);
                      const roots = threadsByLine.get(k) ?? [];
                      const drafting =
                        lineDraft && lineKey(lineDraft.phase, lineDraft.seq, lineDraft.idx) === k;
                      if (!roots.length && !drafting) return null;
                      return (
                        <div className="my-1 ml-14 flex flex-col gap-2 border-l-2 border-line pl-3 font-sans whitespace-normal">
                          {roots.map((root) => (
                            <CommentThread
                              key={root.id}
                              runId={run.id}
                              root={root}
                              replies={repliesOf(root.id)}
                              meId={me.id}
                              hideAnchor
                            />
                          ))}
                          {drafting && (
                            <CommentComposer
                              runId={run.id}
                              anchor={{
                                kind: "plan_line",
                                phase: l.phase,
                                seq: l.seq,
                                line_start: l.idx,
                                line_end: l.idx,
                                snippet: lineDraft.snippet,
                              }}
                              placeholder="Comment on this line…"
                              autoFocus
                              onPosted={() => setLineDraft(null)}
                              onCancel={() => setLineDraft(null)}
                            />
                          )}
                        </div>
                      );
                    }}
                    className="h-[70vh] min-h-[420px] max-md:h-[60vh] max-md:min-h-[320px]"
                  />
                </ErrorBoundary>
              )}
            </TabsContent>

            <TabsContent value="inputs" className="pt-4">
              <h2 className="sr-only">Inputs</h2>
              {provenance.length ? (
                <div className="max-w-[860px]">
                  <Table>
                    <thead>
                      <tr>
                        <Th>Variable</Th>
                        <Th>Provenance</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...provenance]
                        .sort(
                          (a, b) =>
                            Number(isNotReal(b.p)) - Number(isNotReal(a.p)) || a.name.localeCompare(b.name),
                        )
                        .map((x) => (
                          <tr key={x.name}>
                            <Td className="font-data text-[13px]">{x.name}</Td>
                            <Td>
                              <ProvenanceBadge provenance={x.p} />
                            </Td>
                          </tr>
                        ))}
                    </tbody>
                  </Table>
                  <p className="mt-2 text-[13px] text-muted">
                    Where each input came from when this run resolved it. Values are not kept on the run;
                    sensitive values are never shown anywhere.
                  </p>
                </div>
              ) : (
                <EmptyState title="No inputs recorded for this run." />
              )}
            </TabsContent>

            <TabsContent value="discussion" className="pt-4">
              <h2 className="sr-only">Discussion</h2>
              <Discussion
                runId={run.id}
                threads={d.threads}
                meId={me.id}
                anchorHref={anchorHref}
                draft={reviewDraft}
                onDraftDone={() => setReviewDraft(null)}
              />
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  );
}

function checkCounts(checks: { status: string }[]): string {
  if (!checks.length) return "—";
  const n = (s: string) => checks.filter((c) => c.status === s).length;
  return [
    n("ok") && `${n("ok")} passed`,
    n("warn") && `${n("warn")} warning${n("warn") > 1 ? "s" : ""}`,
    n("fail") && `${n("fail")} failed`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The commit SHA's copy button: a small glyph with a 44 px hit area on touch screens. */
function CopySha({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label={done ? "Commit SHA copied" : "Copy commit SHA"}
      title={done ? "Copied" : "Copy commit SHA"}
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
  );
}

/** A horizontally scrolling row (the run tabs on a phone) with a fade on the edge that hides more. */
function ScrollFade({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  useEffect(() => {
    const list = ref.current?.querySelector<HTMLElement>('[role="tablist"]');
    if (!list) return;
    const update = () =>
      setEdges({
        left: list.scrollLeft > 1,
        right: list.scrollLeft + list.clientWidth < list.scrollWidth - 1,
      });
    update();
    list.addEventListener("scroll", update, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(list);
    return () => {
      list.removeEventListener("scroll", update);
      ro?.disconnect();
    };
  }, []);
  return (
    <div ref={ref} className="relative">
      {children}
      {edges.left && (
        <span
          aria-hidden
          className="pointer-events-none absolute top-0 bottom-px left-0 w-8 bg-linear-to-r from-base to-transparent"
        />
      )}
      {edges.right && (
        <span
          aria-hidden
          className="pointer-events-none absolute top-0 right-0 bottom-px w-8 bg-linear-to-l from-base to-transparent"
        />
      )}
    </div>
  );
}

function RunSkeleton() {
  return (
    <div className="flex flex-col gap-3" aria-busy="true">
      <span className="sr-only">Loading the run…</span>
      <Skeleton className="h-6 w-80" />
      <Skeleton className="h-4 w-[32rem] max-w-full" />
      <Skeleton className="h-28 w-full" />
      <div className="flex gap-6">
        <Skeleton className="hidden h-60 w-44 lg:block" />
        <Skeleton className="h-60 flex-1" />
      </div>
    </div>
  );
}
