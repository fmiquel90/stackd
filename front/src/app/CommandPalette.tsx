import { useMemo, useState, type ReactNode } from "react";
import { Command } from "cmdk";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { stacks } from "@/api/resources";
import type { Run, SpaceOverview, User } from "@/api/types";
import { useIsAdmin } from "@/auth/session";
import { useAllEnvironments } from "@/features/data/environments";
import { SPACE_OVERVIEW, useSpaceEnvs } from "@/features/data/spaceEnvs";
import { StateBadge } from "@/identity/StateBadge";
import { summarizeEnv } from "@/lib/envSummary";
import { outcomeOf } from "@/lib/runOutcome";
import { useSpaces } from "./SpaceContext";
import { useTheme } from "./theme";
import { confirmLeave } from "./unsavedGuard";
import { NAV } from "./nav";
import { Kbd } from "@/ui/primitives";
import { docsUrl } from "@/lib/docs";
import { shortId } from "@/lib/ids";

// ⌘K (DESIGN §4.2): the keyboard-first primary navigation. It never performs a state-changing
// action itself — actions on a run open the same confirmation as their button (stage 4 wires them).
// "Needs you" comes first when the viewer has decisions waiting (the same data as the nav badge);
// a pasted run id — whole, or the short form the UI shows (its last 8 hex characters, or any 8+
// leading or trailing part) — opens the run when it is among the runs already loaded: the
// spaces' current ones, and those of the pages visited. A whole id always opens.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A short run id as shown in the UI (`run a638484c`), or a longer part of the UUID. */
const RUN_PREFIX = /^(?:run\s+)?([0-9a-f]{8}[0-9a-f-]{0,28})$/i;

/**
 * The runs already loaded anywhere in the app (env lists, opened runs) whose id starts or ends with
 * `part` — the UI's short id is the UUID's last 8 characters (`shortId`).
 */
export function runsMatching(part: string, cached: Run[]): Run[] {
  const p = part.toLowerCase();
  const seen = new Map<string, Run>();
  for (const r of cached) {
    const id = r.id.toLowerCase();
    if ((id.startsWith(p) || id.endsWith(p)) && !seen.has(r.id)) seen.set(r.id, r);
  }
  return [...seen.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 5);
}

export function CommandPalette({
  open,
  onOpenChange,
  onCloseAutoFocus,
  user,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  /** Where focus goes on close: the opener (the Search button, the focused element under ⌘K). */
  onCloseAutoFocus?: (e: Event) => void;
  user?: User;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();
  const isAdmin = useIsAdmin();
  const { list: spaceList, spacePath, setCurrentId, current } = useSpaces();
  const { needsYou } = useSpaceEnvs(current?.id, user);
  const { theme, toggle } = useTheme();
  const [query, setQuery] = useState("");

  const stackList = useQuery({ queryKey: ["stacks"], queryFn: stacks.list, enabled: open });
  const envList = useAllEnvironments(open);

  const spaceName = useMemo(() => new Map(spaceList.map((s) => [s.id, s.name])), [spaceList]);
  const stackById = new Map((stackList.data ?? []).map((s) => [s.id, s]));
  const envs = (envList.data ?? []).flatMap((env) => {
    const stack = stackById.get(env.stack_id);
    return stack ? [{ env, stack }] : [];
  });
  const envById = new Map(envs.map((e) => [e.env.id, e]));
  const needsYouEnvs = new Set(needsYou.map((n) => n.env.id));
  // The state of the environments whose space is already loaded (the current one is).
  const overviews = qc
    .getQueriesData<SpaceOverview>({ queryKey: [SPACE_OVERVIEW] })
    .flatMap(([, d]) => d?.environments ?? []);
  const runsOf = new Map(overviews.map((e) => [e.id, e.runs]));

  const trimmed = query.trim();
  const prefix = !UUID.test(trimmed) ? RUN_PREFIX.exec(trimmed)?.[1] : undefined;
  const prefixMatches = prefix
    ? runsMatching(prefix, [
        ...overviews.flatMap((e) => e.runs),
        ...qc
          .getQueriesData<Run[]>({ queryKey: ["env-runs"] })
          .flatMap(([, d]) => (Array.isArray(d) ? d : [])),
        ...qc
          .getQueriesData<Run>({ queryKey: ["run"] })
          .flatMap(([, d]) => (d && typeof d === "object" && "id" in d ? [d] : [])),
      ])
    : [];
  const whereOf = (run: Run) => {
    const e = envById.get(run.environment_id);
    return e ? `${e.stack.name}/${e.env.name}` : null;
  };
  const stackPath = (spaceId: string, name: string) =>
    `/s/${encodeURIComponent(spaceName.get(spaceId) ?? "")}/stacks/${encodeURIComponent(name)}`;

  const go = (to: string) => {
    onOpenChange(false);
    setQuery("");
    if (confirmLeave()) navigate(to);
  };
  const run = (fn: () => void) => {
    onOpenChange(false);
    setQuery("");
    fn();
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-scrim" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          onCloseAutoFocus={onCloseAutoFocus}
          className="fixed top-[12vh] left-1/2 z-50 w-[calc(100vw-32px)] max-w-[640px] -translate-x-1/2 overflow-hidden rounded-base border border-control bg-raised text-primary"
        >
          <DialogPrimitive.Title className="sr-only">Command palette</DialogPrimitive.Title>
          <Command label="Command palette" loop>
            <div className="flex items-center gap-2 border-b border-line px-4">
              <Command.Input
                value={query}
                onValueChange={setQuery}
                placeholder="Go to a stack, an environment, a page, or paste a run ID…"
                className="h-12 flex-1 bg-transparent text-[15px] text-primary outline-none placeholder:text-muted max-md:text-[16px]"
              />
              <Kbd>esc</Kbd>
            </div>
            <Command.List className="max-h-[60vh] overflow-auto p-2">
              <Command.Empty className="px-3 py-8 text-center text-muted">No match.</Command.Empty>

              {UUID.test(trimmed) && (
                <Group heading="Run">
                  <Item value={`run ${query}`} onSelect={() => go(`/runs/${trimmed}`)}>
                    Open run <span className="font-data">{shortId(trimmed)}</span>
                  </Item>
                </Group>
              )}

              {prefix && (
                <Group heading="Run">
                  {prefixMatches.map((r) => (
                    <Item key={r.id} value={`run ${query} ${r.id}`} onSelect={() => go(`/runs/${r.id}`)}>
                      Open run <span className="font-data">{shortId(r.id)}</span>
                      {whereOf(r) && <span className="text-muted">{whereOf(r)}</span>}
                      <StateBadge
                        className="ml-auto"
                        state={r.state}
                        outcome={outcomeOf(r)}
                        compact
                        decision={r.state === "unconfirmed" ? "waiting" : undefined}
                      />
                    </Item>
                  ))}
                  {prefixMatches.length === 0 && (
                    // Kept selectable so the group does not vanish under "No match": it says why.
                    <Item value={`run ${query} none`} onSelect={() => undefined}>
                      <span className="text-muted">
                        No loaded run matches <span className="font-data">{prefix}</span> — paste the whole
                        run id to open it.
                      </span>
                    </Item>
                  )}
                </Group>
              )}

              {needsYou.length > 0 && (
                <Group heading="Needs you">
                  {needsYou.map((n) => (
                    <Item
                      key={n.env.id}
                      value={`needs you decision ${n.stack.name}/${n.env.name} ${n.summary.primary!.id}`}
                      onSelect={() => go(`/runs/${n.summary.primary!.id}`)}
                    >
                      <span>
                        <span className="text-muted">{n.stack.name} /</span>{" "}
                        <span className="font-medium">{n.env.name}</span>
                      </span>
                      <span className="font-data text-[13px] text-muted">
                        run {shortId(n.summary.primary!.id)}
                      </span>
                      <StateBadge className="ml-auto" state="unconfirmed" decision="needsYou" compact />
                    </Item>
                  ))}
                </Group>
              )}

              <Group heading="Go to">
                {NAV.filter((n) => !n.adminOnly || isAdmin).map((n) => (
                  <Item key={n.label} value={`page ${n.label}`} onSelect={() => go(n.to(spacePath))}>
                    <n.icon size={15} strokeWidth={1.5} aria-hidden className="text-muted" />
                    {n.label}
                  </Item>
                ))}
              </Group>

              {(stackList.data?.length ?? 0) > 0 && (
                <Group heading="Stacks">
                  {stackList.data!.map((s) => (
                    <Item
                      key={s.id}
                      value={`stack ${s.name} ${spaceName.get(s.space_id)}`}
                      onSelect={() => go(stackPath(s.space_id, s.name))}
                    >
                      <span className="font-medium">{s.name}</span>
                      <span className="ml-auto text-[13px] text-muted">{spaceName.get(s.space_id)}</span>
                    </Item>
                  ))}
                </Group>
              )}

              {envs.length > 0 && (
                <Group heading="Environments">
                  {envs.map(({ env: e, stack: s }) => {
                    const runs = runsOf.get(e.id);
                    const primary = runs ? summarizeEnv(e, runs).primary : undefined;
                    const outcome = primary ? outcomeOf(primary) : null;
                    return (
                      <Item
                        key={e.id}
                        value={`env ${s.name}/${e.name} ${e.tier} ${primary ? `${primary.state} ${outcome ?? ""}` : ""}`}
                        onSelect={() =>
                          go(`${stackPath(s.space_id, s.name)}/envs/${encodeURIComponent(e.name)}`)
                        }
                      >
                        <span>
                          <span className="text-muted">{s.name} /</span>{" "}
                          <span className="font-medium">{e.name}</span>
                        </span>
                        <span className="ml-auto flex items-center gap-3">
                          {primary && (
                            <StateBadge
                              state={primary.state}
                              outcome={outcome}
                              compact
                              decision={
                                primary.state === "unconfirmed"
                                  ? needsYouEnvs.has(e.id)
                                    ? "needsYou"
                                    : "waiting"
                                  : undefined
                              }
                            />
                          )}
                          {runs && !primary && <span className="text-[13px] text-muted">never run</span>}
                          <span className="text-[13px] text-muted">tier {e.tier}</span>
                        </span>
                      </Item>
                    );
                  })}
                </Group>
              )}

              <Group heading="Actions">
                <Item value="action toggle theme" onSelect={() => run(toggle)}>
                  Switch to {theme === "dark" ? "light" : "dark"} theme
                </Item>
                <Item
                  value="action copy link url"
                  onSelect={() =>
                    run(
                      () =>
                        void navigator.clipboard?.writeText(
                          window.location.origin + location.pathname + location.search,
                        ),
                    )
                  }
                >
                  Copy the link to this page
                </Item>
                <Item
                  value="action documentation docs help guide"
                  onSelect={() => run(() => window.open(docsUrl("guide"), "_blank", "noopener,noreferrer"))}
                >
                  Open the documentation <span className="ml-auto text-[12px] text-muted">new tab</span>
                </Item>
              </Group>

              {spaceList.length > 1 && (
                <Group heading="Spaces">
                  {spaceList.map((s) => (
                    <Item key={s.id} value={`space ${s.name}`} onSelect={() => run(() => setCurrentId(s.id))}>
                      Switch to space <span className="font-medium">{s.name}</span>
                    </Item>
                  ))}
                </Group>
              )}
            </Command.List>
          </Command>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function Group({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <Command.Group
      heading={heading}
      className="mb-1 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-[12px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted"
    >
      {children}
    </Command.Group>
  );
}

function Item({ value, onSelect, children }: { value: string; onSelect: () => void; children: ReactNode }) {
  return (
    <Command.Item
      value={value}
      onSelect={onSelect}
      className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-base px-2.5 py-1.5 text-[14px] data-[selected=true]:bg-surface"
    >
      {children}
    </Command.Item>
  );
}
