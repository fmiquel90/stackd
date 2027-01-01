import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useNavigationType, useSearchParams } from "react-router-dom";
import { Copy, Ellipsis, Github } from "lucide-react";
import { ApiError } from "@/api/client";
import { graphApi, rollouts, runs, tiers, users } from "@/api/resources";
import { useAnnounce } from "@/app/announcer";
import { useSpaces } from "@/app/SpaceContext";
import { useSession } from "@/auth/session";
import { useSpaceEnvs, type EnvEntry } from "@/features/data/spaceEnvs";
import { EnvCell } from "@/identity/EnvCell";
import { ModifierChips, RunStateBadge } from "@/identity/StateBadge";
import { downstreamOf, type CascadeStep } from "@/lib/cascade";
import { Button } from "@/ui/Button";
import { cn } from "@/ui/cn";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/ui/overlays";
import {
  Banner,
  EmptyState,
  HelpLink,
  Input,
  NativeSelect,
  PageHeader,
  RelativeTime,
  Sha,
  Skeleton,
} from "@/ui/primitives";
import { AttentionZone } from "./AttentionZone";
import {
  attentionOf,
  envColumns,
  matchesState,
  STATE_FILTERS,
  type AttentionGroup,
  type StateFilter,
} from "./attention";
import { Matrix, type Selection } from "./Matrix";
import { NewStackDialog } from "./NewStackDialog";
import { useQueryHealth } from "./queryHealth";
import { QueryError } from "@/ui/ProblemBanner";
import { NewEnvironmentDialog } from "@/features/rollouts/NewEnvironmentDialog";
import { shortId } from "@/lib/ids";

// The overview (DESIGN §5.1): filters, attention zone, then the stack × environment matrix. Filters,
// the attention groups shown in full, the selected cell and the cascade preview live in the URL (?q,
// ?state, ?tier, ?all, ?sel, ?cascade).

export function OverviewPage() {
  const { current: space, list: spaces } = useSpaces();
  const me = useSession().data ?? null;
  const navigate = useNavigate();
  // Rollouts that wait on someone (SPECS §21): listed above the matrix, like the attention zone.
  const activeRollouts = useQuery({
    queryKey: ["rollouts", space?.id],
    queryFn: () => rollouts.list(space!.id),
    enabled: !!space,
  });
  const startRollout = useMutation({
    mutationFn: (name: string) => rollouts.create(space!.id, name),
    onSuccess: (r) => navigate(`/rollouts/${r.id}`),
  });
  const [params, setParams] = useSearchParams();
  const [cloneOpen, setCloneOpen] = useState(false);
  const data = useSpaceEnvs(space?.id, me);
  const catalog = useQuery({ queryKey: ["tiers"], queryFn: tiers.list });
  const people = useQuery({ queryKey: ["mentionable"], queryFn: users.mentionable, staleTime: 5 * 60_000 });
  const cascadeOn = params.get("cascade") === "1";
  const graph = useQuery({
    queryKey: ["graph"],
    queryFn: graphApi.get,
    staleTime: 60_000,
    enabled: cascadeOn,
  });

  // Functional update: two writes in a row (a keystroke, then a selection) each start from the
  // latest URL, never from the `params` captured by this render.
  const set = useCallback(
    (patch: Record<string, string | null>) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === "" || v === "all") next.delete(k);
            else next.set(k, v);
          }
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );

  // The filter box owns its text: the URL is written behind it (debounced), so fast typing never
  // loses a keystroke to a re-render from the URL (UX review §2.2).
  const urlQ = params.get("q") ?? "";
  const [qText, setQText] = useState(urlQ);
  const lastWritten = useRef(urlQ);
  useEffect(() => {
    // The URL changed from elsewhere (Back, "Clear the filters"): follow it.
    if (urlQ !== lastWritten.current) {
      lastWritten.current = urlQ;
      setQText(urlQ);
    }
  }, [urlQ]);
  useEffect(() => {
    if (qText === lastWritten.current) return;
    const t = setTimeout(() => {
      lastWritten.current = qText;
      set({ q: qText });
    }, 250);
    return () => clearTimeout(t);
  }, [qText, set]);

  const spaceBase = space ? `/s/${encodeURIComponent(space.name)}` : "/";
  const envHref = (stack: string, env: string) =>
    `${spaceBase}/stacks/${encodeURIComponent(stack)}/envs/${encodeURIComponent(env)}`;
  const emailOf = (id: string | null | undefined) =>
    id ? (people.data?.find((u) => u.id === id)?.email ?? null) : null;

  const q = qText.trim().toLowerCase();
  const stateFilter = (params.get("state") ?? "all") as StateFilter;
  const tierFilter = params.get("tier") ?? "";

  const health = useQueryHealth(data.stacks, data.entries);
  const unloaded = data.entries.filter((e) => health.failedEnvs.has(e.env.id)).length;
  const attention = data.entries
    .filter((e) => !health.failedEnvs.has(e.env.id))
    .map((e) => attentionOf(e, envHref(e.stack.name, e.env.name)))
    .filter((x) => x !== null);
  useAnnounceAttention(attention, !data.loading && !!space, space?.id);
  // Back from an env or a run lands here with ?sel=: give focus back to that cell.
  const restoreFocus = useNavigationType() === "POP";

  const expandedGroups = new Set((params.get("all") ?? "").split(",") as AttentionGroup[]);
  const toggleGroup = (g: AttentionGroup) => {
    const next = new Set(expandedGroups);
    if (!next.delete(g)) next.add(g);
    set({ all: [...next].filter(Boolean).join(",") });
  };

  // The filters narrow the attention zone as they narrow the matrix, env by env. The announcements
  // above and the zone's total stay on the whole space: a filter never makes a decision disappear unsaid.
  const textMatches = (e: EnvEntry) =>
    !q || e.stack.name.toLowerCase().includes(q) || e.env.name.toLowerCase().includes(q);
  const shownAttention = attention.filter(
    ({ entry: e }) =>
      (!tierFilter || e.env.tier === tierFilter) &&
      textMatches(e) &&
      (stateFilter === "all" || matchesState(e, stateFilter, envHref(e.stack.name, e.env.name))),
  );

  const visibleEntries = data.entries.filter((e) => !tierFilter || e.env.tier === tierFilter);
  const columns = envColumns(visibleEntries, catalog.data);
  const byKey = new Map(visibleEntries.map((e) => [`${e.stack.name}/${e.env.name}`, e]));
  const rows = data.stacks.filter((s) => {
    const mine = visibleEntries.filter((e) => e.stack.id === s.id);
    const textOk =
      !q || s.name.toLowerCase().includes(q) || mine.some((e) => e.env.name.toLowerCase().includes(q));
    const stateOk =
      stateFilter === "all" || mine.some((e) => matchesState(e, stateFilter, envHref(s.name, e.env.name)));
    return textOk && stateOk;
  });
  const fourEyesColumns = new Set(
    columns.filter((c) => {
      const inCol = visibleEntries.filter((e) => e.env.name === c);
      return inCol.length > 0 && inCol.every((e) => e.tier?.requires_four_eyes);
    }),
  );

  const sel: Selection | null = (() => {
    const v = params.get("sel");
    if (!v || !v.includes("/")) return null;
    const [stack, env] = v.split("/");
    return { stack, env };
  })();
  const selectedEntry = sel ? byKey.get(`${sel.stack}/${sel.env}`) : undefined;
  const downstream = useMemo(() => {
    if (!cascadeOn || !selectedEntry || !graph.data) return new Map<string, CascadeStep>();
    return new Map(downstreamOf(selectedEntry.env.id, graph.data.edges).map((s) => [s.envId, s]));
  }, [cascadeOn, selectedEntry, graph.data]);

  if (!space) return <OverviewSkeleton />;

  const tierNames = (catalog.data ?? []).map((t) => t.name);
  const canWrite = me && me.role !== "reader";
  const otherSpacesWithStacks = spaces.filter((s) => s.id !== space.id);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        className="items-center"
        title={
          <>
            Overview <span className="text-[15px] font-normal text-muted">{space.name}</span>
          </>
        }
        actions={
          canWrite && (
            <>
              {data.entries.length > 0 && (
                <>
                  {/* Desktop: its own button. Phones: in a "More" menu, so the header stays one row. */}
                  <Button
                    className="max-sm:hidden"
                    icon={<Copy size={14} aria-hidden />}
                    onClick={() => setCloneOpen(true)}
                  >
                    New environment from…
                  </Button>
                  <Menu>
                    <MenuTrigger asChild>
                      <Button
                        variant="ghost"
                        className="sm:hidden"
                        aria-label="More actions"
                        icon={<Ellipsis size={18} aria-hidden />}
                      />
                    </MenuTrigger>
                    <MenuContent align="end">
                      <MenuItem onSelect={() => setCloneOpen(true)}>
                        <Copy size={14} aria-hidden /> New environment from…
                      </MenuItem>
                    </MenuContent>
                  </Menu>
                  <NewEnvironmentDialog
                    spaceId={space.id}
                    spaceName={space.name}
                    spaceBase={spaceBase}
                    entries={data.entries}
                    tiers={catalog.data ?? []}
                    isAdmin={me?.role === "admin"}
                    onRollOut={(name) => startRollout.mutate(name)}
                    open={cloneOpen}
                    onOpenChange={setCloneOpen}
                  />
                </>
              )}
              {data.stacks.length > 0 && <ImportLink to={`${spaceBase}/import`} />}
              <NewStackDialog spaceId={space.id} spaceName={space.name} />
            </>
          )
        }
      />

      {startRollout.error && (
        <Banner tone="failed" role="alert" title="The rollout was not created">
          {startRollout.error instanceof ApiError
            ? (startRollout.error.detail ?? startRollout.error.title)
            : String(startRollout.error)}
        </Banner>
      )}
      {(activeRollouts.data ?? [])
        .filter((r) => r.state === "awaiting_approval" || r.state === "paused" || r.state === "running")
        .map((r) => (
          <Banner
            key={r.id}
            tone={r.state === "running" ? "info" : "decision"}
            title={`Rollout ${r.name}`}
            action={
              <Link className="link" to={`/rollouts/${r.id}`}>
                Open
              </Link>
            }
          >
            {r.state === "awaiting_approval"
              ? "Awaiting approval."
              : r.state === "paused"
                ? "Paused: waiting for someone."
                : "Running."}{" "}
            {r.done} / {r.members} environments done.
          </Banner>
        ))}

      {health.stacksError ? (
        <QueryError
          error={health.stacksError}
          title={`The stacks of ${space.name} could not be loaded`}
          onRetry={health.retry}
        />
      ) : data.loading && !data.entries.length ? (
        <OverviewSkeleton />
      ) : data.stacks.length === 0 ? (
        <EmptyState
          title={`No stack in ${space.name} yet.`}
          action={canWrite ? <ImportLink to={`${spaceBase}/import`} primary /> : undefined}
        >
          Import the stacks a GitHub repository already holds, or create one by hand with New stack.{" "}
          <HelpLink topic="defineStack">Defining a stack</HelpLink>
          {otherSpacesWithStacks.length > 0 && (
            <span>
              {" "}
              Other spaces:{" "}
              {otherSpacesWithStacks.map((s, i) => (
                <span key={s.id}>
                  {i > 0 && ", "}
                  <Link className="link" to={`/s/${encodeURIComponent(s.name)}`}>
                    {s.name}
                  </Link>
                </span>
              ))}
            </span>
          )}
        </EmptyState>
      ) : (
        <>
          {(unloaded > 0 || health.failedStacks.size > 0) && (
            <QueryError
              error={health.firstError}
              title={unloadedTitle(unloaded, health.failedStacks.size)}
              onRetry={health.retry}
            >
              {" "}
              {unloaded === 1 && health.failedStacks.size === 0
                ? "Its cell says “Couldn't load”; a decision on it is not listed below."
                : "Their cells say “Couldn't load”; decisions on them are not listed below."}
            </QueryError>
          )}
          <div className="flex flex-wrap items-center gap-2" role="search" aria-label="Filter the overview">
            <label className="flex flex-col gap-1 max-sm:w-full">
              <span className="sr-only">Filter</span>
              <Input
                value={qText}
                onChange={(e) => setQText(e.target.value)}
                placeholder="Filter stacks or environments"
                className="w-72 max-sm:w-full"
              />
            </label>
            <label className="flex flex-col gap-1 max-sm:min-w-0 max-sm:flex-1">
              <span className="sr-only">State</span>
              <NativeSelect
                value={stateFilter}
                onChange={(e) => set({ state: e.target.value })}
                className="max-sm:w-full"
              >
                {STATE_FILTERS.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <label className="flex flex-col gap-1 max-sm:min-w-0 max-sm:flex-1">
              <span className="sr-only">Tier</span>
              <NativeSelect
                value={tierFilter}
                onChange={(e) => set({ tier: e.target.value })}
                className="max-sm:w-full"
              >
                <option value="">All tiers</option>
                {tierNames.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </NativeSelect>
            </label>
          </div>

          <AttentionZone
            items={shownAttention}
            total={attention.length}
            expanded={expandedGroups}
            onToggleGroup={toggleGroup}
            spaceName={space.name}
            emailOf={emailOf}
            incomplete={unloaded > 0 || health.failedStacks.size > 0}
          />

          {rows.length === 0 ? (
            <EmptyState title="No stack matches these filters.">
              <button
                type="button"
                className="link"
                onClick={() => setParams(new URLSearchParams(), { replace: true })}
              >
                Clear the filters
              </button>
            </EmptyState>
          ) : (
            <>
              <div className="max-md:hidden">
                <Matrix
                  stacks={rows}
                  columns={columns}
                  byKey={byKey}
                  selected={sel}
                  onSelect={(s) => set({ sel: `${s.stack}/${s.env}` })}
                  downstream={downstream}
                  envHref={envHref}
                  onToggleCascade={() => set({ cascade: cascadeOn ? null : "1" })}
                  fourEyesColumns={fourEyesColumns}
                  cascadeOn={cascadeOn}
                  failedEnvs={health.failedEnvs}
                  failedStacks={health.failedStacks}
                  restoreFocus={restoreFocus}
                />
              </div>
              <MobileList
                rows={rows}
                entries={visibleEntries}
                envHref={envHref}
                failedEnvs={health.failedEnvs}
                failedStacks={health.failedStacks}
              />
              {selectedEntry && (
                <SelectionDetails
                  entry={selectedEntry}
                  unknown={health.failedEnvs.has(selectedEntry.env.id)}
                  envHref={envHref(selectedEntry.stack.name, selectedEntry.env.name)}
                  emailOf={emailOf}
                  canWrite={!!canWrite}
                  cascadeOn={cascadeOn}
                  onToggleCascade={() => set({ cascade: cascadeOn ? null : "1" })}
                  downstream={[...downstream.values()]}
                  labelOf={(envId) => {
                    const e = data.entries.find((x) => x.env.id === envId);
                    return e ? `${e.stack.name}/${e.env.name}` : shortId(envId);
                  }}
                  onPlanned={(id) => navigate(`/runs/${id}`)}
                />
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

/** To the import page: a link, styled as the header's buttons. */
function ImportLink({ to, primary }: { to: string; primary?: boolean }) {
  return (
    <Link
      to={to}
      className={cn(
        "inline-flex h-9 items-center gap-1.5 rounded-base px-3.5 font-medium max-md:h-11",
        primary ? "bg-primary text-onfill hover:bg-primary/90" : "border border-control hover:bg-raised",
      )}
    >
      <Github size={14} aria-hidden />
      Import from GitHub
    </Link>
  );
}

function SelectionDetails({
  entry,
  unknown,
  envHref,
  emailOf,
  canWrite,
  cascadeOn,
  onToggleCascade,
  downstream,
  labelOf,
  onPlanned,
}: {
  entry: EnvEntry;
  unknown: boolean;
  envHref: string;
  emailOf: (id: string | null | undefined) => string | null;
  canWrite: boolean;
  cascadeOn: boolean;
  onToggleCascade: () => void;
  downstream: CascadeStep[];
  labelOf: (envId: string) => string;
  onPlanned: (runId: string) => void;
}) {
  const { env, stack, summary } = entry;
  const run = unknown ? null : summary.primary;
  const plan = useMutation({ mutationFn: () => runs.trigger(env.id), onSuccess: (r) => onPlanned(r.id) });
  const who = run?.triggered_by === "manual" ? emailOf(run.trigger_user_id) : run?.triggered_by;
  // `s` opens the downstream preview here, below the matrix: bring it into view (it is often below
  // the fold) without moving focus; Esc closes it, from the matrix or from here.
  const downstreamRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (cascadeOn) downstreamRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [cascadeOn]);
  return (
    // Esc from any control inside the panel (its buttons) closes the preview — a keyboard shortcut
    // delegated from interactive children, as the matrix does.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <section
      aria-label={`${stack.name} / ${env.name}`}
      className="flex flex-col gap-3 rounded-base border border-line bg-surface p-4 max-md:hidden"
      onKeyDown={(e) => {
        if (e.key === "Escape" && cascadeOn) {
          e.preventDefault();
          onToggleCascade();
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-3">
        <Link to={envHref} className="text-section font-semibold hover:underline">
          <span className="font-normal text-muted">{stack.name} /</span> {env.name}
        </Link>
        <span className="text-[13px] text-muted">
          tier {env.tier} · branch <span className="font-data">{env.branch}</span>
        </span>
        <ModifierChips modifiers={summary.modifiers} />
        <span className="ml-auto flex gap-2">
          <Button size="sm" variant="ghost" onClick={onToggleCascade} aria-pressed={cascadeOn}>
            {cascadeOn ? "Hide downstream" : "Show downstream"}
          </Button>
          {run && (
            <Link
              to={`/runs/${run.id}`}
              className="inline-flex h-8 items-center rounded-base border border-control px-3 text-[13px] font-medium hover:bg-raised"
            >
              Open run
            </Link>
          )}
          <Link
            to={envHref}
            className="inline-flex h-8 items-center rounded-base border border-control px-3 text-[13px] font-medium hover:bg-raised"
          >
            Open environment
          </Link>
          {canWrite && !summary.active && (
            <Button size="sm" variant="primary" loading={plan.isPending} onClick={() => plan.mutate()}>
              Plan
            </Button>
          )}
        </span>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[14px] sm:grid-cols-[auto_1fr_auto_1fr]">
        <dt className="text-muted">Deployed commit</dt>
        <dd>
          <Sha value={summary.deployedSha} copy />
        </dd>
        <dt className="text-muted">Branch head</dt>
        <dd>
          <Sha value={env.head_sha} copy />{" "}
          {summary.modifiers.stale && <span className="text-muted">(ahead of deployed)</span>}
        </dd>
        <dt className="text-muted">{summary.active ? "Active run" : "Last outcome"}</dt>
        <dd className="flex flex-wrap items-center gap-2">
          {run ? (
            <>
              <RunStateBadge
                run={run}
                decision={
                  run.state === "unconfirmed" ? (entry.rights?.needsYou ? "needsYou" : "waiting") : undefined
                }
              />
              <span className="text-muted">
                {who ? `${who} · ` : ""}
                <RelativeTime value={run.finished_at ?? run.created_at} />
              </span>
            </>
          ) : unknown ? (
            <span className="font-medium text-st-failed">
              <span aria-hidden>? </span>couldn't load its runs
            </span>
          ) : (
            <span className="text-muted">never run</span>
          )}
        </dd>
        {entry.whoMayConfirm && (
          <>
            <dt className="text-muted">Confirm needs</dt>
            <dd>{entry.whoMayConfirm}</dd>
          </>
        )}
      </dl>
      {cascadeOn && (
        <div ref={downstreamRef} className="text-[14px]" role="region" aria-label="Downstream preview">
          <span className="eyebrow mr-2 text-muted">Downstream</span>
          {downstream.length === 0
            ? "nothing — no dependency starts from this environment."
            : downstream.map((s, i) => (
                <span key={s.envId}>
                  {i > 0 && ", "}
                  {labelOf(s.envId)}
                  <span className="text-muted">
                    {s.likelihood === "will_plan" ? " (will plan)" : " (if outputs change)"}
                  </span>
                </span>
              ))}
        </div>
      )}
      {cascadeOn && <span className="text-[13px] text-muted">Esc closes the preview.</span>}
      {plan.error && (
        <Banner tone="failed" role="alert" title="The API refused the plan">
          {plan.error instanceof ApiError ? (plan.error.detail ?? plan.error.title) : String(plan.error)}
        </Banner>
      )}
    </section>
  );
}

/** < 768 px: one block per stack, its environments as full-width rows (DESIGN §5.1). */
function MobileList({
  rows,
  entries,
  envHref,
  failedEnvs,
  failedStacks,
}: {
  rows: { id: string; name: string }[];
  entries: EnvEntry[];
  envHref: (s: string, e: string) => string;
  failedEnvs: Set<string>;
  failedStacks: Set<string>;
}) {
  return (
    <ul className="flex flex-col gap-3 md:hidden">
      {rows.map((s) => (
        <li key={s.id} className="rounded-base border border-line bg-surface">
          <div className="border-b border-line px-4 py-2.5 text-[15px] font-semibold">{s.name}</div>
          {failedStacks.has(s.id) && (
            <p className="px-4 py-2.5 text-[14px] font-medium text-st-failed">
              <span aria-hidden>? </span>Its environments could not be loaded.
            </p>
          )}
          <ul>
            {entries
              .filter((e) => e.stack.id === s.id)
              .map((e) => (
                <li key={e.env.id} className="border-b border-line last:border-b-0">
                  <Link
                    to={envHref(s.name, e.env.name)}
                    className="flex min-h-12 items-center gap-3 px-4 py-1.5 hover:bg-raised"
                  >
                    <span className="w-20 shrink-0 truncate text-[14px] font-medium">{e.env.name}</span>
                    <EnvCell
                      summary={e.summary}
                      needsYou={!!e.rights?.needsYou}
                      unknown={failedEnvs.has(e.env.id)}
                      className="min-w-0 flex-1"
                    />
                  </Link>
                </li>
              ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

function unloadedTitle(envs: number, stacks: number): string {
  const parts = [];
  if (envs) parts.push(`${envs} ${envs === 1 ? "environment" : "environments"}`);
  if (stacks) parts.push(`the environments of ${stacks} ${stacks === 1 ? "stack" : "stacks"}`);
  return `${parts.join(" and ")} could not be loaded`.replace(/^./, (c) => c.toUpperCase());
}

/**
 * Live changes of the attention zone, spoken through the app's polite live region (DESIGN §7): a
 * new decision for the viewer by name, otherwise the new count. Never on the first load — the page
 * itself says that.
 */
function useAnnounceAttention(
  items: { group: string; entry: EnvEntry }[],
  ready: boolean,
  spaceId: string | undefined,
) {
  const announce = useAnnounce();
  const prev = useRef<{ space: string | undefined; count: number; needsYou: Set<string> } | null>(null);
  const needsYou = items.filter((i) => i.group === "needs_you").map((i) => i.entry.env.id);
  const sig = `${items.length}|${needsYou.join(",")}`;
  useEffect(() => {
    if (!ready) return;
    const now = { space: spaceId, count: items.length, needsYou: new Set(needsYou) };
    const before = prev.current;
    prev.current = now;
    if (!before || before.space !== spaceId) return; // first load of this space: nothing "changed"
    const fresh = items.filter((i) => i.group === "needs_you" && !before.needsYou.has(i.entry.env.id));
    if (fresh.length === 1)
      announce(`New decision: ${fresh[0].entry.stack.name} / ${fresh[0].entry.env.name} needs you.`);
    else if (fresh.length > 1) announce(`${fresh.length} new decisions need you.`);
    else if (now.count !== before.count)
      announce(`Attention: ${now.count} ${now.count === 1 ? "item" : "items"}.`);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `sig` stands for items/needsYou
  }, [sig, ready, announce, spaceId]);
}

function OverviewSkeleton() {
  return (
    <div className="flex flex-col gap-3" aria-busy="true">
      <span className="sr-only">Loading the overview…</span>
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-8 w-96 max-w-full" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}
