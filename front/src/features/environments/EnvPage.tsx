import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ChevronDown, RefreshCw } from "lucide-react";
import { environments, rollouts, runs, stacks, tiers, users } from "@/api/resources";
import type { Environment, PlanOptions, Run, TierDef } from "@/api/types";
import { useLiveSignals } from "@/api/stream";
import { useSpaces } from "@/app/SpaceContext";
import { useSession } from "@/auth/session";
import { CommandPanel } from "@/components/CommandPanel";
import { PlanOptionsFields, parseAddresses, toPlanOptions } from "@/components/PlanOptions";
import { DependenciesPanel } from "@/components/DependenciesPanel";
import { PromotePanel } from "@/components/PromotePanel";
import { PageLoading } from "@/features/stacks/PageLoading";
import { NewEnvironmentDialog, useCloneEntries } from "@/features/rollouts/NewEnvironmentDialog";
import { EnvCell } from "@/identity/EnvCell";
import { ModifierChips } from "@/identity/StateBadge";
import { driftCheckText, summarizeEnv } from "@/lib/envSummary";
import { applyReasonsOn, needsYouOn } from "@/lib/permissions";
import { outcomeOf } from "@/lib/runOutcome";
import { ProblemBanner, QueryError } from "@/ui/ProblemBanner";
import { Button } from "@/ui/Button";
import { Dialog, DialogContent, Menu, MenuContent, MenuItem, MenuTrigger } from "@/ui/overlays";
import {
  Banner,
  EmptyState,
  PageHeader,
  Pill,
  RelativeTime,
  Sha,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/ui/primitives";
import { EnvInputs, EnvOutputs } from "./EnvInputs";
import { EnvSettings } from "./EnvSettings";
import { EnvState } from "./EnvState";
import { RunsHistory, type RunKind } from "./RunsHistory";

// The environment page (DESIGN §5.8, new in v2): what is deployed versus the branch head, the run
// history, and everything to operate and configure the env. Tabs and filters live in the URL.

type Tab = "runs" | "inputs" | "outputs" | "dependencies" | "state" | "settings";
const TABS: Tab[] = ["runs", "inputs", "outputs", "dependencies", "state", "settings"];

export function EnvPage() {
  const { stack: stackName = "", env: envName = "" } = useParams();
  const { current: space } = useSpaces();
  const me = useSession().data;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [dialog, setDialogState] = useState<null | "promote" | "command" | "destroy" | "clone" | "options">(
    null,
  );
  // Plan options (SPECS §3.5) typed in the "Plan with options…" / destroy dialogs: one address per line.
  const [targets, setTargets] = useState("");
  const [replace, setReplace] = useState("");
  // Every dialog opens (and closes) with empty plan options: addresses typed then cancelled in one
  // dialog must never pre-fill the other — a destroy would silently become targeted.
  const setDialog = (next: typeof dialog) => {
    setTargets("");
    setReplace("");
    setDialogState(next);
  };

  const stackList = useQuery({ queryKey: ["stacks"], queryFn: stacks.list });
  const stack = stackList.data?.find((s) => s.space_id === space?.id && s.name === stackName);
  const envs = useQuery({
    queryKey: ["environments", stack?.id],
    queryFn: () => stacks.environments(stack!.id),
    enabled: !!stack,
  });
  const env = envs.data?.find((e) => e.name === envName);
  const runList = useQuery({
    queryKey: ["env-runs", env?.id],
    queryFn: () => runs.list(env!.id),
    enabled: !!env,
    refetchInterval: 60_000,
  });
  const catalog = useQuery({ queryKey: ["tiers"], queryFn: tiers.list });
  // A rollout of every environment of this name in the space (SPECS §21): created awaiting
  // approval; its page shows the order and the approval.
  const rollOut = useMutation({
    mutationFn: (name: string) => rollouts.create(space!.id, name),
    onSuccess: (r) => navigate(`/rollouts/${r.id}`),
  });
  const people = useQuery({ queryKey: ["mentionable"], queryFn: users.mentionable, staleTime: 5 * 60_000 });

  useLiveSignals(env ? [`environment:${env.id}`] : [], (s) => {
    if (s.kind !== "run_event" || !env) return;
    qc.invalidateQueries({ queryKey: ["env-runs", env.id] });
    qc.invalidateQueries({ queryKey: ["environments", env.stack_id] });
  });

  const plan = useMutation({
    mutationFn: (opts: {
      type?: "tracked" | "destroy";
      downstream?: boolean;
      options?: PlanOptions | null;
    }) => runs.trigger(env!.id, opts.type ?? "tracked", !!opts.downstream, opts.options),
    onSuccess: (r) => navigate(`/runs/${r.id}`),
  });
  const refresh = useMutation({
    mutationFn: () => environments.refreshHead(env!.id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["environments", env!.stack_id] }),
  });
  const acknowledge = useMutation({
    mutationFn: () => environments.acknowledgeOutOfBand(env!.id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["environments", env!.stack_id] }),
  });

  // An error is not an absence: only a list that loaded and lacks the name is "not found".
  if (stackList.error && !stackList.data)
    return (
      <QueryError
        error={stackList.error}
        title="The stacks could not be loaded"
        onRetry={() => void stackList.refetch()}
      />
    );
  if (envs.error && !envs.data)
    return (
      <QueryError
        error={envs.error}
        title={`The environments of ${stackName} could not be loaded`}
        onRetry={() => void envs.refetch()}
      />
    );
  if (stackList.isLoading || envs.isLoading || !space)
    return <PageLoading label="Loading the environment…" />;
  if (!stack || !env)
    return (
      <EmptyState title="Environment not found">
        No environment <span className="font-medium">{envName}</span> in stack{" "}
        <span className="font-medium">{stackName}</span>.{" "}
        <Link to="/" className="link">
          Go to the overview
        </Link>
      </EmptyState>
    );

  const tab = (TABS as string[]).includes(params.get("tab") ?? "") ? (params.get("tab") as Tab) : "runs";
  const setParam = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === "" || v === "all") next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  };
  const summary = summarizeEnv(env, runList.data ?? []);
  const drift = driftCheckText(env);
  const tier = catalog.data?.find((t) => t.name === env.tier);
  const canWrite = !!me && !me.disabled && me.role !== "reader";
  const isAdmin = me?.role === "admin";
  const stackPath = `/s/${encodeURIComponent(space.name)}/stacks/${encodeURIComponent(stack.name)}`;
  const emailOf = (id: string | null) => (id ? (people.data?.find((u) => u.id === id)?.email ?? null) : null);
  const siblings = (envs.data ?? []).filter((e) => e.id !== env.id).map((e) => ({ id: e.id, name: e.name }));
  const error = [plan, refresh, rollOut, acknowledge].find((m) => m.error)?.error;
  const oob = env.out_of_band_change;
  const runsUnknown = !!runList.error && !runList.data;
  const promoteTo = promotionTarget(env, envs.data ?? [], catalog.data ?? [], runList.data ?? []);
  const promoteFrom = params.get("promote");

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-5">
        <PageHeader
          title={
            <>
              <Link to={stackPath} className="hover:underline">
                {stack.name}
              </Link>{" "}
              <span className="text-muted">/</span> {env.name}
            </>
          }
          meta={
            <>
              <Pill>Tier {env.tier}</Pill>
              {tier?.requires_four_eyes && <Pill>Four-eyes</Pill>}
              {env.protected && <Pill>Protected</Pill>}
              {env.require_second_pair_of_eyes && <Pill>Second pair of eyes</Pill>}
              {env.autodeploy && <Pill>Autodeploy</Pill>}
              {env.managed_state && <Pill>Managed state</Pill>}
            </>
          }
          actions={
            canWrite && (
              <>
                <Menu>
                  <MenuTrigger asChild>
                    <Button icon={<ChevronDown size={14} aria-hidden />}>More</Button>
                  </MenuTrigger>
                  <MenuContent align="end">
                    <MenuItem onSelect={() => plan.mutate({ downstream: true })}>
                      Plan with downstream
                    </MenuItem>
                    <MenuItem onSelect={() => setDialog("options")}>Plan with options…</MenuItem>
                    <MenuItem onSelect={() => setDialog("promote")}>Promote from a sibling…</MenuItem>
                    <MenuItem onSelect={() => setDialog("command")}>Run a command…</MenuItem>
                    <MenuItem onSelect={() => setDialog("clone")}>New environment from…</MenuItem>
                    <MenuItem onSelect={() => rollOut.mutate(env.name)}>
                      Roll out every “{env.name}” environment
                    </MenuItem>
                    {me?.can_destroy && (
                      <MenuItem onSelect={() => setDialog("destroy")}>Plan a destroy…</MenuItem>
                    )}
                  </MenuContent>
                </Menu>
                <Button
                  variant="primary"
                  loading={plan.isPending && !plan.variables?.type}
                  onClick={() => plan.mutate({})}
                >
                  Plan
                </Button>
              </>
            )
          }
        />

        {/* Summary strip (v2.1): label over value, no box — the tabs below are the next block. */}
        <dl className="flex flex-wrap items-start gap-x-10 gap-y-4">
          <div className="flex min-w-[200px] flex-col gap-1.5">
            <dt className="eyebrow">{summary.active ? "Active run" : "Last outcome"}</dt>
            <dd>
              <EnvCell
                summary={summary}
                needsYou={needsYouOn(summary.primary, env, tier, me)}
                unknown={runsUnknown}
              />
            </dd>
          </div>
          <div className="flex flex-col gap-1.5">
            <dt className="eyebrow">Branch</dt>
            <dd className="flex h-6 items-center text-[14px]">{env.branch}</dd>
          </div>
          <div className="flex flex-col gap-1.5">
            <dt className="eyebrow">Deployed</dt>
            <dd className="flex h-6 items-center text-[14px]">
              <Sha value={summary.deployedSha} copy />
            </dd>
          </div>
          <div className="flex flex-col gap-1.5">
            <dt className="eyebrow">Head</dt>
            <dd className="flex h-6 items-center gap-2 text-[14px]">
              <Sha value={env.head_sha} copy />
              <ModifierChips modifiers={{ stale: summary.modifiers.stale }} />
              {canWrite && (
                <Button
                  size="sm"
                  variant="ghost"
                  loading={refresh.isPending}
                  onClick={() => refresh.mutate()}
                  icon={<RefreshCw size={12} aria-hidden />}
                >
                  Refresh
                </Button>
              )}
            </dd>
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <dt className="eyebrow">Drift</dt>
            <dd className="flex flex-col gap-1 text-[14px]">
              {summary.modifiers.drift ? (
                <span className="flex h-6 items-center gap-2">
                  <ModifierChips modifiers={{ drift: summary.modifiers.drift }} />
                  {env.drift_run_id && (
                    <Link to={`/runs/${env.drift_run_id}?tab=plan`} className="link">
                      see the drift
                    </Link>
                  )}
                </span>
              ) : (
                <span className="flex min-h-6 items-center text-muted">
                  <span>
                    {drift.text}
                    {drift.checkedAt && (
                      <>
                        {" "}
                        · checked <RelativeTime value={drift.checkedAt} />
                      </>
                    )}
                  </span>
                </span>
              )}
              {oob && (
                <span className="flex flex-wrap items-center gap-2">
                  <ModifierChips modifiers={{ outOfBand: true }} />
                  <span className="text-muted">
                    serial <span className="font-data">{oob.expected_serial ?? "none"}</span> expected,{" "}
                    <span className="font-data">{oob.observed_serial ?? "none"}</span> found
                    {oob.observed_lineage !== oob.expected_lineage && " (another state lineage)"} ·{" "}
                    <RelativeTime value={oob.detected_at} />
                  </span>
                  {oob.run_id && (
                    <Link to={`/runs/${oob.run_id}`} className="link">
                      seen by this run
                    </Link>
                  )}
                  {me && applyReasonsOn(env, me).length === 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={acknowledge.isPending}
                      onClick={() => acknowledge.mutate()}
                    >
                      Acknowledge
                    </Button>
                  )}
                </span>
              )}
              {env.locked && <ModifierChips modifiers={{ locked: true }} />}
            </dd>
          </div>
        </dl>
        {error && <ProblemBanner error={error} title="The API refused the action" />}
        {canWrite && promoteTo && (
          <Banner
            title={`First apply on ${env.name} done`}
            action={
              <Link
                to={`${stackPath}/envs/${encodeURIComponent(promoteTo.name)}?promote=${env.id}`}
                className="link"
              >
                Promote to {promoteTo.name}
              </Link>
            }
          >
            Next step: plan this commit on {promoteTo.name}. The apply there is confirmed as usual.
          </Banner>
        )}
      </div>

      <Tabs value={tab} onValueChange={(v) => setParam({ tab: v === "runs" ? null : v, sub: null })}>
        <TabsList>
          <TabsTrigger value="runs">
            Runs <span className="text-[13px] text-muted tabular-nums">{runList.data?.length ?? ""}</span>
          </TabsTrigger>
          <TabsTrigger value="inputs">Inputs</TabsTrigger>
          <TabsTrigger value="outputs">Outputs</TabsTrigger>
          <TabsTrigger value="dependencies">Dependencies</TabsTrigger>
          <TabsTrigger value="state">State</TabsTrigger>
          <TabsTrigger value="settings">Settings</TabsTrigger>
        </TabsList>
        <TabsContent value="runs" className="pt-5">
          {runsUnknown ? (
            <QueryError
              error={runList.error}
              title="The runs of this environment could not be loaded"
              onRetry={() => void runList.refetch()}
            />
          ) : runList.isLoading ? (
            <PageLoading label="Loading the runs…" className="h-40" />
          ) : (
            <RunsHistory
              runs={runList.data ?? []}
              kind={(params.get("kind") as RunKind) ?? "all"}
              onKind={(k) => setParam({ kind: k })}
              emailOf={emailOf}
              firstRun={
                <FirstRunSteps
                  envName={env.name}
                  canWrite={canWrite}
                  planning={plan.isPending}
                  onInputs={() => setParam({ tab: "inputs" })}
                  onPlan={() => plan.mutate({})}
                />
              }
            />
          )}
        </TabsContent>
        <TabsContent value="inputs" className="pt-5">
          <EnvInputs envId={env.id} canWrite={canWrite} />
        </TabsContent>
        <TabsContent value="outputs" className="pt-5">
          <EnvOutputs envId={env.id} />
        </TabsContent>
        <TabsContent value="dependencies" className="max-w-[960px] pt-5">
          <DependenciesPanel envId={env.id} />
        </TabsContent>
        <TabsContent value="state" className="pt-5">
          <EnvState env={env} isAdmin={isAdmin} />
        </TabsContent>
        <TabsContent value="settings" className="pt-5">
          <EnvSettings
            key={env.id}
            env={env}
            canWrite={canWrite}
            isAdmin={isAdmin}
            sub={params.get("sub")}
            onSub={(s) => setParam({ sub: s === "general" ? null : s })}
            stackPath={stackPath}
            space={space}
            onRenamed={(name) =>
              navigate(`${stackPath}/envs/${encodeURIComponent(name)}?tab=settings`, { replace: true })
            }
            onDeleted={() => navigate(stackPath)}
          />
        </TabsContent>
      </Tabs>

      <Dialog
        open={dialog === "promote" || (!!promoteFrom && dialog === null && canWrite)}
        onOpenChange={(v) => {
          setDialog(v ? "promote" : null);
          if (!v && promoteFrom) setParam({ promote: null });
        }}
      >
        <DialogContent
          title={`Promote to ${env.name}`}
          description="Re-deploy the commit currently applied on a sibling environment. The apply is confirmed as usual."
        >
          <PromotePanel envId={env.id} siblings={siblings} defaultFrom={promoteFrom ?? undefined} />
        </DialogContent>
      </Dialog>
      <Dialog open={dialog === "command"} onOpenChange={(v) => setDialog(v ? "command" : null)}>
        <DialogContent
          wide
          title={`Run a command on ${env.name}`}
          description="One allowlisted subcommand. Mutating commands need the apply permission."
        >
          <CommandPanel envId={env.id} managedState={env.managed_state} isAdmin={isAdmin} />
        </DialogContent>
      </Dialog>
      {dialog === "clone" && (
        <CloneFromHere
          spaceId={space.id}
          spaceName={space.name}
          reference={env.name}
          tiers={catalog.data ?? []}
          isAdmin={isAdmin}
          onClose={() => setDialog(null)}
          onRollOut={(name) => rollOut.mutate(name)}
        />
      )}
      <Dialog open={dialog === "options"} onOpenChange={(v) => setDialog(v ? "options" : null)}>
        <DialogContent
          wide
          title={`Plan ${env.name} with options`}
          description="A targeted or replace plan. The apply is confirmed by a human as usual."
        >
          <PlanOptionsFields
            defaultOpen
            targets={targets}
            replace={replace}
            onTargets={setTargets}
            onReplace={setReplace}
          />
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!toPlanOptions(targets, replace)}
              loading={plan.isPending && !!plan.variables?.options && plan.variables.type !== "destroy"}
              onClick={() => plan.mutate({ options: toPlanOptions(targets, replace) })}
            >
              Plan
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={dialog === "destroy"} onOpenChange={(v) => setDialog(v ? "destroy" : null)}>
        <DialogContent title={`Plan a destroy of ${env.name}`}>
          <p className="mb-3">
            This plans the destruction of every resource of the environment (or only of the target addresses
            below). Nothing is destroyed until someone with the destroy permission confirms it — by typing{" "}
            <span className="font-data">{env.name}</span>.
          </p>
          <div className="mb-3">
            <PlanOptionsFields
              allowReplace={false}
              targets={targets}
              replace=""
              onTargets={setTargets}
              onReplace={() => {}}
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={plan.isPending && plan.variables?.type === "destroy"}
              onClick={() => plan.mutate({ type: "destroy", options: toPlanOptions(targets, "") })}
            >
              {parseAddresses(targets).length ? "Plan the targeted destroy" : "Plan the destroy"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** "New environment from…" opened from the env page: this env's name preselected as the model. The
 * space's environments are only fetched while it is open. */
function CloneFromHere({
  spaceId,
  spaceName,
  reference,
  tiers: tierDefs,
  isAdmin,
  onClose,
  onRollOut,
}: {
  spaceId: string;
  spaceName: string;
  reference: string;
  tiers: TierDef[];
  isAdmin: boolean;
  onClose: () => void;
  /** Offered once created: start a rollout of the new environment. */
  onRollOut: (envName: string) => void;
}) {
  const entries = useCloneEntries(spaceId);
  return (
    <NewEnvironmentDialog
      open
      onOpenChange={(v) => !v && onClose()}
      spaceId={spaceId}
      spaceName={spaceName}
      spaceBase={`/s/${encodeURIComponent(spaceName)}`}
      entries={entries}
      tiers={tierDefs}
      isAdmin={isAdmin}
      defaultReference={reference}
      onRollOut={onRollOut}
    />
  );
}

/**
 * The env to suggest promoting to after this env's first successful apply: the next one of the
 * stack in tier order (the catalog's position, then the env's), when there is one. Null otherwise —
 * the last stage has nowhere to promote to, and after the first apply the suggestion goes away.
 */
export function promotionTarget(
  env: Environment,
  siblings: Environment[],
  catalog: TierDef[],
  runList: Run[],
): Environment | null {
  const applied = runList.filter((r) => r.type === "tracked" && outcomeOf(r) === "applied");
  if (applied.length !== 1) return null;
  const rank = (e: Environment): [number, number] => [
    catalog.find((t) => t.name === e.tier)?.position ?? 999,
    e.position,
  ];
  const [tp, ep] = rank(env);
  const later = siblings
    .filter((e) => e.id !== env.id)
    .filter((e) => {
      const [t, p] = rank(e);
      return t > tp || (t === tp && p > ep);
    })
    .sort((a, b) => {
      const [at, ap] = rank(a);
      const [bt, bp] = rank(b);
      return at - bt || ap - bp;
    });
  return later[0] ?? null;
}

/** A new environment's next steps, instead of an empty run list (UX review §2.4). */
function FirstRunSteps({
  envName,
  canWrite,
  planning,
  onInputs,
  onPlan,
}: {
  envName: string;
  canWrite: boolean;
  planning: boolean;
  onInputs: () => void;
  onPlan: () => void;
}) {
  return (
    <section
      aria-labelledby="first-run"
      className="flex max-w-[72ch] flex-col gap-3 rounded-base bg-surface px-5 py-5"
    >
      <h2 id="first-run" className="text-section font-semibold">
        {envName} has never run
      </h2>
      <ol className="flex flex-col gap-3 text-[14px]">
        <li className="flex flex-col gap-1.5">
          <span>
            <span className="font-semibold">1. Review its inputs.</span>{" "}
            <span className="text-muted">
              The Inputs tab shows what the next run injects; Discover inputs reads the repository and adds
              the variables your code requires, to fill in.
            </span>
          </span>
          <span>
            <Button size="sm" onClick={onInputs}>
              Review inputs
            </Button>
          </span>
        </li>
        <li className="flex flex-col gap-1.5">
          <span>
            <span className="font-semibold">2. Plan.</span>{" "}
            <span className="text-muted">
              A worker computes the changes; nothing is applied until someone allowed to confirms the plan.
            </span>
          </span>
          {canWrite && (
            <span>
              <Button size="sm" variant="primary" loading={planning} onClick={onPlan}>
                Plan {envName}
              </Button>
            </span>
          )}
        </li>
      </ol>
    </section>
  );
}
